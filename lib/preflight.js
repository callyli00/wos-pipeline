/**
 * 开工预检：把「浏览器能用 → WOS 打得开 → 页面可用 → 下载链路能跑通」
 * 变成一次可重复的实测，结果写入账本（run.preflight）。
 *
 * 设计：
 *  - 由插件直接通过 bsk CLI（BrowserSkill daemon）驱动浏览器，不依赖模型先加载
 *    browser-skill 技能、也不依赖 bsk_* 工具是否已注册。
 *  - 预检使用独立的 bsk scope，并在 finally 里 close，不占用/不残留工作 tab。
 *  - 不抛业务错误：任何一项失败都写成 checks[]，由调用方决定 status。
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { runPaths } from './run.js';

export const DEFAULT_PREFLIGHT_URL =
  'https://webofscience.clarivate.cn/wos/woscc/advanced-search';

/** WOS 高级检索页的本地检索界面特征（VOM 文本）。 */
const SEARCH_UI_RE = /Query Preview|Query editor|Search box 1|FIELDED SEARCH/i;

/** 预检专用的极小 PDF：只要求 %PDF- 头可分辨、可落盘。 */
const PROBE_PDF = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /S /WOS-PREFLIGHT >>\n%%EOF\n';

const PROBE_HTML = [
  '<!doctype html>',
  '<html><head><meta charset="utf-8"><title>WOS preflight probe</title></head>',
  '<body><a id="dl" href="/probe.pdf" download="wos-preflight-probe.pdf">download probe</a></body></html>',
].join('');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 定位 bsk 可执行文件：显式配置 > PATH > ~/.local/bin。
 * （browser-skill 插件会把 ~/.local/bin 加进 PATH，但 Host 进程的 PATH 不一定带。）
 */
export function findBskExecutable(resolved) {
  const names = process.platform === 'win32' ? ['bsk.exe', 'bsk'] : ['bsk'];
  const candidates = [];
  const configured = resolved?.bskPath || process.env.BSK_PATH || '';
  if (configured) candidates.push(configured);
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) candidates.push(path.join(dir, name));
  }
  for (const name of names) {
    candidates.push(path.join(os.homedir(), '.local', 'bin', name));
  }
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* 单个候选不可读就跳过 */
    }
  }
  return null;
}

/** 执行 bsk 子命令并尽量解析 stdout 的 JSON（bsk --json 成功时是纯 JSON）。 */
function execBsk(exe, args, { timeoutMs = 30000, signal } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      execFile(
        exe,
        args,
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, signal },
        (error, stdout, stderr) => {
          const text = String(stdout ?? '');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          done({
            ok: !error,
            code: error && typeof error.code === 'number' ? error.code : error ? -1 : 0,
            error: error ? String(error.message || error) : null,
            stderr: String(stderr ?? '').slice(0, 600),
            stdout: text.slice(0, 4000),
            json,
          });
        },
      );
    } catch (error) {
      done({ ok: false, code: -1, error: String(error?.message ?? error), stderr: '', stdout: '', json: undefined });
    }
  });
}

/** 探测目录是否可写（写一个临时文件再删掉，不留下痕迹）。 */
export function dirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.wos-preflight-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return { ok: true, dir };
  } catch (error) {
    return { ok: false, dir, error: String(error?.message ?? error) };
  }
}

/** 观察循环：等 WOS 页面渲染出检索界面（首次 open 的 VOM 常常还是空壳）。 */
async function observeUntilReady(exe, scope, { timeoutMs, signal, isReady }) {
  const deadline = Date.now() + timeoutMs;
  let text = '';
  while (Date.now() < deadline) {
    if (signal?.aborted) break;
    const result = await execBsk(
      exe,
      ['observe', '--scope', scope, '--json', '--max-tokens', '2000'],
      { timeoutMs: 15000, signal },
    );
    if (result.json && typeof result.json.text === 'string') {
      text = result.json.text;
      if (isReady(text)) return { ready: true, text };
    }
    await sleep(1000);
  }
  return { ready: false, text };
}

/**
 * 执行一次完整预检。返回 checks/evidence 与整体判定；不抛业务错误。
 *
 * 检查项（critical=true 的任一项失败 = 预检不通过）：
 *   bsk_cli / browser_connected / wos_opened / wos_identity / wos_search_ui /
 *   wos_not_challenged / download_dir / download_probe
 * 非关键项（只做提示）：
 *   wos_access（是否已登录；未登录时 WOS 检索页仍可用，但全文下载可能受限）
 */
export async function probePreflight({ run, resolved, url, browser, timeoutMs, signal }) {
  const checks = [];
  const add = (id, ok, detail, critical = true) => {
    checks.push({ id, ok: Boolean(ok), critical, detail: String(detail ?? '') });
  };

  const startedAt = new Date().toISOString();
  const evidence = {
    url: String(url || resolved?.preflight?.url || DEFAULT_PREFLIGHT_URL),
    browser: null,
    title: null,
    finalUrl: null,
    signedIn: null,
    startedAt,
    finishedAt: null,
  };

  const exe = findBskExecutable(resolved);
  add('bsk_cli', Boolean(exe), exe || '未找到 bsk 可执行文件（需要 BrowserSkill；或设置 PATH / preflight.bskPath）');

  let browserId = String(browser || resolved?.preflight?.browser || '').trim();
  if (exe) {
    const r = await execBsk(exe, ['browsers', '--json'], { timeoutMs: 15000, signal });
    const list = Array.isArray(r.json) ? r.json : Array.isArray(r.json?.browsers) ? r.json.browsers : [];
    const connected = list.filter((b) => b && b.instance_id && b.unresponsive !== true);
    if (!browserId) browserId = connected[0]?.instance_id ?? '';
    add(
      'browser_connected',
      connected.length > 0,
      connected.length > 0
        ? `browser=${browserId}（共 ${connected.length} 个已连接实例）`
        : '没有已连接的浏览器：确认 Chrome 已打开且 BrowserSkill 扩展已连接（bsk browsers）',
    );
  } else {
    add('browser_connected', false, 'bsk 不可用，无法检查浏览器连接');
  }
  evidence.browser = browserId || null;

  const wosScope = `wos-preflight-${run.runId}-${Date.now().toString(36)}`;
  const dlScope = `${wosScope}-dl`;
  let wosOpenedJson = null;
  let wosText = '';
  let dlOk = false;
  let downloadDirs = { downloadsDir: null, browserDownloadsDir: null };

  if (exe) {
    try {
      // 防止上一轮的残留会话占用同名 scope（本次 scope 唯一，冗余但保守）
      await execBsk(exe, ['close', '--scope', wosScope], { timeoutMs: 8000, signal }).catch(() => {});

      if (browserId) {
        const openArgs = [
          'open',
          evidence.url,
          '--browser',
          browserId,
          '--scope',
          wosScope,
          '--json',
          '--max-tokens',
          '1500',
          '--timeout-ms',
          String(Math.max(5000, Math.min(timeoutMs || 30000, 30000))),
        ];
        const opened = await execBsk(exe, openArgs, { timeoutMs: (timeoutMs || 30000) + 15000, signal });
        wosOpenedJson = opened.json;
        if (wosOpenedJson && typeof wosOpenedJson === 'object' && typeof wosOpenedJson.url === 'string') {
          evidence.title = wosOpenedJson.title || null;
          evidence.finalUrl = wosOpenedJson.url || null;
          wosText = typeof wosOpenedJson.vom === 'string' ? wosOpenedJson.vom : '';
        } else {
          add('wos_open_error', false, opened.error || opened.stdout.slice(0, 300) || 'bsk open 没有返回 JSON');
        }
      }
    } catch (error) {
      add('wos_open_error', false, String(error?.message ?? error));
    }

    const op = checks.find((c) => c.id === 'wos_open_error');
    add('wos_opened', Boolean(wosOpenedJson && wosOpenedJson.title), wosOpenedJson?.title || op?.detail || '未能打开 WOS 页面');

    if (wosOpenedJson) {
      const isReady = (text) => SEARCH_UI_RE.test(text);
      const waited = await observeUntilReady(exe, wosScope, { timeoutMs: Math.max(5000, Math.min(timeoutMs || 20000, 30000)), signal, isReady });
      if (waited.text) wosText = waited.text;
      wosText = `${wosText}\n${waited.text}`;
    }

    const hay = `${evidence.title || ''}\n${evidence.finalUrl || ''}\n${wosText}`;
    add('wos_identity', /web of science/i.test(hay), evidence.title || evidence.finalUrl || '无页面标题');
    const searchUiReady = SEARCH_UI_RE.test(wosText);
    add(
      'wos_search_ui',
      searchUiReady,
      searchUiReady ? '检索界面已渲染' : '未观察到检索界面（页面可能还没加载完，或不是 WOS 检索页）',
    );
    const challenged = /unusual activity|verify you are human|are you a robot|hcaptcha|请稍候|just a moment/i.test(hay);
    add('wos_not_challenged', !challenged, challenged ? '页面出现人机验证/挑战；请先在浏览器里通过后再重试预检' : '未见人机验证');
    const signInVisible = /button\s+"Sign\s*In"|"Sign In"/i.test(wosText);
    evidence.signedIn = wosText ? !signInVisible : null;
    add('wos_access', evidence.signedIn === true, evidence.signedIn === true ? '已登录' : signInVisible ? '未登录（Sign In 可见）：检索页可用，但出版商全文下载可能受订阅限制' : '未检出登录状态', false);

    // 下载目录 + 实际下载探针
    downloadDirs.downloadsDir = dirWritable(runPaths(run.dir).downloads);
    downloadDirs.browserDownloadsDir = dirWritable(path.join(os.homedir(), 'Downloads'));
    add(
      'download_dir',
      downloadDirs.downloadsDir.ok && downloadDirs.browserDownloadsDir.ok,
      [downloadDirs.downloadsDir, downloadDirs.browserDownloadsDir]
        .map((d) => `${d.ok ? 'ok' : 'FAIL'} ${d.dir}${d.ok ? '' : ` — ${d.error}`}`)
        .join('; '),
    );

    if (browserId && !signal?.aborted) {
      const server = http.createServer((req, res) => {
        if (req.url === '/probe.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(PROBE_HTML);
        } else if (req.url === '/probe.pdf') {
          res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': Buffer.byteLength(PROBE_PDF) });
          res.end(PROBE_PDF);
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      const outFile = path.join(os.tmpdir(), `wos-preflight-${process.pid}-${Date.now()}.pdf`);
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', resolve);
        });
        const port = server.address().port;
        const opened = await execBsk(
          exe,
          ['open', `http://127.0.0.1:${port}/probe.html`, '--browser', browserId, '--scope', dlScope, '--json', '--max-tokens', '300', '--timeout-ms', '10000'],
          { timeoutMs: 20000, signal },
        );
        if (!opened.ok) {
          add('download_probe', false, `测试页打开失败：${opened.error || opened.stdout.slice(0, 200)}`);
        } else {
          const dl = await execBsk(
            exe,
            ['download', '--selector', '#dl', '--out', outFile, '--scope', dlScope, '--json', '--overwrite', '--timeout', '30s'],
            { timeoutMs: 60000, signal },
          );
          dlOk = Boolean(
            dl.ok && fs.existsSync(outFile) && fs.readFileSync(outFile).subarray(0, 5).toString('latin1') === '%PDF-',
          );
          add('download_probe', dlOk, dlOk ? `本地测试页下载落盘成功，%PDF- 头通过（${fs.statSync(outFile).size} B）` : `下载探针失败：${dl.error || dl.stdout.slice(0, 200) || '未拿到 %PDF- 文件'}`);
        }
      } catch (error) {
        add('download_probe', false, `下载探针异常：${String(error?.message ?? error)}`);
      } finally {
        try {
          await execBsk(exe, ['close', '--scope', dlScope], { timeoutMs: 8000 });
        } catch {
          /* ignore */
        }
        server.close();
        try {
          fs.unlinkSync(outFile);
        } catch {
          /* ignore */
        }
      }
    } else {
      add('download_probe', false, '没有可用浏览器，跳过下载探针');
    }
  }

  // finally: 关掉 WOS 预检 scope（无论成功失败），避免残留 tab/session
  if (exe) {
    try {
      await execBsk(exe, ['close', '--scope', wosScope], { timeoutMs: 8000 });
    } catch {
      /* ignore */
    }
  }

  evidence.finishedAt = new Date().toISOString();
  const failed = checks.filter((c) => c.critical !== false && !c.ok);
  const warnings = checks.filter((c) => c.critical === false && !c.ok);
  return {
    ok: failed.length === 0,
    checks,
    warnings,
    evidence: { ...evidence, downloadDirs: { downloadsDir: downloadDirs.downloadsDir?.dir ?? null, browserDownloadsDir: downloadDirs.browserDownloadsDir?.dir ?? null, ok: downloadDirs.downloadsDir?.ok === true && downloadDirs.browserDownloadsDir?.ok === true } },
    durationMs: Date.now() - new Date(startedAt).getTime(),
  };
}

export { PROBE_PDF, PROBE_HTML };
