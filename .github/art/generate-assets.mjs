#!/usr/bin/env node
// Generates honest marketplace PNG assets for Revive using headless Google Chrome.
// Sample data mirrors src/panel.check.ts exclusively (no personal paths or real sessions).
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..', '..')
const assetsDir = join(repoRoot, 'assets')
const chromeBin = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

mkdirSync(assetsDir, { recursive: true })
const work = mkdtempSync(join(tmpdir(), 'revive-art-'))

const SHARED_CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", sans-serif; }
  .mono { font-family: "SF Mono", ui-monospace, Menlo, Monaco, monospace; }
  .dark {
    --bg: #0f1115;
    --surface: #151921;
    --card: #1b202b;
    --border: #2a3140;
    --fg: #eef1f6;
    --muted: #8b95a7;
    --accent: #38bdf8;
    --accent-bg: rgba(56,189,248,0.14);
    --ok: #34d399;
    --ok-bg: rgba(52,211,153,0.14);
    --warn: #fbbf24;
    --warn-bg: rgba(251,191,36,0.13);
    --danger: #f87171;
    --danger-bg: rgba(248,113,113,0.14);
    --primary: #e2e8f0;
    --primary-fg: #0f1115;
  }
  .light {
    --bg: #f4f6f9;
    --surface: #ffffff;
    --card: #f8fafc;
    --border: #dbe2ea;
    --fg: #111827;
    --muted: #5b6577;
    --accent: #0284c7;
    --accent-bg: rgba(2,132,199,0.1);
    --ok: #059669;
    --ok-bg: rgba(5,150,105,0.1);
    --warn: #b45309;
    --warn-bg: rgba(217,119,6,0.12);
    --danger: #dc2626;
    --danger-bg: rgba(220,38,38,0.1);
    --primary: #111827;
    --primary-fg: #ffffff;
  }
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    color: var(--fg);
    box-shadow: 0 20px 50px rgba(0,0,0,0.22);
  }
  .panel-header { display: flex; justify-content: space-between; align-items: center; }
  .title-row { display: flex; align-items: center; gap: 8px; }
  .panel-title { font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
  .badge { font-size: 11px; font-weight: 600; padding: 3px 8px; border-radius: 999px; white-space: nowrap; }
  .badge-accent { background: var(--accent-bg); color: var(--accent); }
  .badge-ok { background: var(--ok-bg); color: var(--ok); }
  .badge-warn { background: var(--warn-bg); color: var(--warn); }
  .badge-danger { background: var(--danger-bg); color: var(--danger); }
  .badge-muted { background: rgba(128,128,128,0.14); color: var(--muted); }
  .tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
  .tab { font-size: 12px; font-weight: 500; padding: 5px 10px; border-radius: 7px; color: var(--muted); }
  .tab.active { background: var(--card); color: var(--fg); border: 1px solid var(--border); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; }
  .card-title { font-size: 12.5px; font-weight: 600; }
  .card-desc { font-size: 11.5px; color: var(--muted); line-height: 1.45; }
  .table { border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
  .tr { display: grid; padding: 9px 12px; font-size: 11.5px; border-bottom: 1px solid var(--border); align-items: center; gap: 8px; }
  .tr:last-child { border-bottom: none; }
  .tr.head { background: var(--card); color: var(--muted); font-weight: 600; font-size: 11px; }
  .tr-3 { grid-template-columns: 1.05fr 1fr 1.15fr; }
  .btns { display: flex; justify-content: flex-end; gap: 8px; }
  .btn { font-size: 11.5px; font-weight: 550; padding: 6px 11px; border-radius: 7px; border: 1px solid var(--border); color: var(--fg); background: var(--surface); }
  .btn-primary { background: var(--primary); color: var(--primary-fg); border-color: transparent; }
  .btn-danger { background: var(--danger); color: #fff; border-color: transparent; }
  .callout { border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; }
  .callout-danger { background: var(--danger-bg); border: 1px solid rgba(248,113,113,0.45); }
  .callout-warn { background: var(--warn-bg); border: 1px solid rgba(251,191,36,0.4); }
  .kv { display: flex; flex-direction: column; gap: 7px; font-size: 12px; }
  .kv-row { display: flex; justify-content: space-between; align-items: center; }
  .kv-k { color: var(--muted); }
  .code { background: var(--bg); border: 1px solid var(--border); border-radius: 7px; padding: 7px 10px; font-size: 11px; color: var(--fg); }
  .space-row { display: flex; justify-content: space-between; align-items: center; padding: 9px 11px; border: 1px solid var(--border); border-radius: 8px; font-size: 12px; }
  .note { font-size: 11px; color: var(--muted); line-height: 1.4; }
  .label { font-size: 11px; font-weight: 600; color: var(--muted); }
  .input { border: 1px solid var(--border); background: var(--surface); border-radius: 7px; padding: 7px 10px; font-size: 12px; color: var(--fg); }
`

function iconHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body { width: 256px; height: 256px; background: transparent; overflow: hidden; }
  </style></head><body>
    <svg width="256" height="256" viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#0f172a"/>
          <stop offset="100%" stop-color="#1e293b"/>
        </linearGradient>
        <linearGradient id="ring" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#38bdf8"/>
          <stop offset="100%" stop-color="#34d399"/>
        </linearGradient>
      </defs>
      <rect x="8" y="8" width="240" height="240" rx="54" fill="url(#bg)" stroke="#334155" stroke-width="4"/>
      <path d="M180 94 A64 64 0 1 0 192 134" fill="none" stroke="url(#ring)" stroke-width="18" stroke-linecap="round"/>
      <path d="M148 96 L186 96 L186 58" fill="none" stroke="url(#ring)" stroke-width="18" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M104 114 L126 128 L104 142" fill="none" stroke="#f8fafc" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>
      <line x1="132" y1="142" x2="154" y2="142" stroke="#34d399" stroke-width="11" stroke-linecap="round"/>
    </svg>
  </body></html>`
}

function restorePanelHtml() {
  return `<div class="panel" style="width: 440px;">
    <div class="panel-header">
      <div class="title-row">
        <span class="panel-title">Revive</span>
        <span class="badge badge-accent">3 cmd</span>
      </div>
      <span class="note">Refresh</span>
    </div>
    <div class="tabs">
      <span class="tab active">Restore</span>
      <span class="tab">Spaces</span>
      <span class="tab">Clone</span>
      <span class="tab">Setup</span>
    </div>
    <div class="card">
      <div class="card-title">Last snapshot</div>
      <div class="card-desc">3 of 3 panes with a command (1 agent)</div>
      <div class="kv-row" style="margin-top: 4px; font-size: 11px;">
        <span class="kv-k">Saved 5 minutes ago</span>
        <span class="badge badge-muted">manual</span>
      </div>
    </div>
    <div class="table">
      <div class="tr head tr-3"><span>Program</span><span>Folder</span><span>Decision</span></div>
      <div class="tr tr-3">
        <span><strong>claude</strong> <span class="note">(claude)</span></span>
        <span class="mono note">/projects/app</span>
        <span><span class="badge badge-accent">will resume agent</span></span>
      </div>
      <div class="tr tr-3">
        <span><strong>ssh</strong></span>
        <span class="mono note">/projects/app</span>
        <span><span class="badge badge-ok">will relaunch</span></span>
      </div>
      <div class="tr tr-3">
        <span><strong>custom-script</strong></span>
        <span class="mono note">/projects/app</span>
        <span><span class="badge badge-warn">not allowed</span></span>
      </div>
    </div>
    <div class="btns">
      <span class="btn">Save now</span>
      <span class="btn">Restore missing</span>
      <span class="btn btn-primary">Relaunch idle panes</span>
    </div>
  </div>`
}

function spacesClonePanelHtml() {
  return `<div class="panel" style="width: 440px;">
    <div class="panel-header">
      <div class="title-row">
        <span class="panel-title">Revive</span>
        <span class="badge badge-accent">2 spaces</span>
      </div>
      <span class="note">Refresh</span>
    </div>
    <div class="tabs">
      <span class="tab">Restore</span>
      <span class="tab active">Spaces</span>
      <span class="tab">Clone</span>
      <span class="tab">Setup</span>
    </div>
    <div style="display:flex; gap:8px; align-items:end;">
      <div style="flex:1; display:flex; flex-direction:column; gap:5px;">
        <span class="label">Save current workspace as space</span>
        <div class="input">e.g. backend-dev</div>
      </div>
      <span class="btn btn-primary">Save space</span>
    </div>
    <div class="space-row">
      <div><strong>backend-dev</strong> <span class="note">· 3 panes · 1 agent</span></div>
      <div style="display:flex; gap:6px;">
        <span class="btn" style="padding:4px 8px;">Open copy</span>
        <span class="btn" style="padding:4px 8px; color:var(--danger);">Delete</span>
      </div>
    </div>
    <div class="space-row">
      <div><strong>api-stack</strong> <span class="note">· 4 panes · 2 agents</span></div>
      <div style="display:flex; gap:6px;">
        <span class="btn" style="padding:4px 8px;">Open copy</span>
        <span class="btn" style="padding:4px 8px; color:var(--danger);">Delete</span>
      </div>
    </div>
    <div class="card" style="margin-top:4px;">
      <div class="card-title">Clone Plan · app-main → experiment-copy</div>
      <div class="table" style="margin-top:4px;">
        <div class="tr head tr-3"><span>Source</span><span>Layout</span><span>Action</span></div>
        <div class="tr tr-3">
          <span>app-main</span>
          <span class="mono note">2t / 3p / 1a</span>
          <span><span class="badge badge-ok">create</span></span>
        </div>
      </div>
      <span class="note">Source agents stay live; copied agents resume by exact session ID.</span>
    </div>
  </div>`
}

function recoveryPanelHtml() {
  return `<div class="panel" style="width: 440px;">
    <div class="panel-header">
      <div class="title-row">
        <span class="panel-title">Revive</span>
        <span class="badge badge-danger">Recovery Pending</span>
      </div>
      <span class="note">Refresh</span>
    </div>
    <div class="callout callout-danger">
      <div class="card-title" style="color:var(--danger);">Interrupted recovery</div>
      <div class="card-desc" style="color:var(--fg);">A relaunch stopped in state "partial". Saves and restores wait until it is acknowledged.</div>
      <div class="code mono">gen-2026-12-27-abc123</div>
      <div><span class="btn btn-danger">Acknowledge without retry</span></div>
    </div>
    <div class="tabs">
      <span class="tab active">Restore</span>
      <span class="tab">Spaces</span>
      <span class="tab">Clone</span>
      <span class="tab">Setup</span>
    </div>
    <div class="card">
      <div class="card-title">Last snapshot</div>
      <div class="card-desc">3 of 3 panes with a command (1 agent)</div>
      <div class="kv-row" style="margin-top: 4px; font-size: 11px;">
        <span class="kv-k">Saved 10 minutes ago</span>
        <span class="badge badge-muted">autosave</span>
      </div>
    </div>
    <div class="btns">
      <span class="btn" style="opacity:0.5;">Save now</span>
      <span class="btn" style="opacity:0.5;">Relaunch idle panes</span>
    </div>
  </div>`
}

function setupPanelHtml() {
  return `<div class="panel" style="width: 440px;">
    <div class="panel-header">
      <div class="title-row">
        <span class="panel-title">Revive</span>
        <span class="badge badge-accent">3 cmd</span>
      </div>
      <span class="note">Refresh</span>
    </div>
    <div class="tabs">
      <span class="tab">Restore</span>
      <span class="tab">Spaces</span>
      <span class="tab">Clone</span>
      <span class="tab active">Setup</span>
    </div>
    <div class="card">
      <div class="card-title">Shell hooks</div>
      <div class="kv" style="margin-top:4px;">
        <div class="kv-row"><span class="kv-k">zsh</span><span class="badge badge-ok">installed</span></div>
        <div class="kv-row"><span class="kv-k">bash</span><span class="badge badge-warn">missing</span></div>
        <div class="kv-row"><span class="kv-k">fish</span><span class="badge badge-warn">missing</span></div>
      </div>
      <div style="margin-top:6px; display:flex; flex-direction:column; gap:6px;">
        <div><span class="btn btn-primary">Install CLI &amp; hook</span></div>
        <div class="code mono">orca-revive install</div>
      </div>
    </div>
    <div class="card">
      <div class="card-title">Configuration</div>
      <div class="note mono">~/.config/orca-revive/config.toml</div>
      <div class="kv" style="margin-top:4px;">
        <div class="kv-row"><span class="kv-k">auto_save</span><span class="badge badge-ok">on</span></div>
        <div class="kv-row"><span class="kv-k">auto_restore</span><span class="badge badge-ok">on</span></div>
        <div class="kv-row"><span class="kv-k">resume_agents</span><span>on</span></div>
        <div class="kv-row"><span class="kv-k">retention</span><span>10</span></div>
      </div>
      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:4px;">
        <span class="badge badge-accent">ssh</span>
        <span class="badge badge-accent">top</span>
        <span class="badge badge-accent">claude</span>
        <span class="badge badge-accent">codex</span>
        <span class="badge badge-accent">omp</span>
      </div>
    </div>
  </div>`
}

function coverHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${SHARED_CSS}
    body {
      width: 1600px; height: 1000px;
      background: radial-gradient(circle at 18% 20%, #162436 0%, #0b0e14 55%, #090d12 100%);
      display: flex; align-items: center; justify-content: space-between;
      padding: 72px 84px; gap: 56px;
    }
    .hero { max-width: 560px; color: #f1f5f9; display: flex; flex-direction: column; gap: 22px; }
    .eyebrow { display: inline-flex; align-items: center; gap: 10px; font-size: 15px; font-weight: 600; color: #38bdf8; }
    h1 { font-size: 68px; font-weight: 760; letter-spacing: -0.035em; line-height: 1.02; }
    .sub { font-size: 22px; line-height: 1.48; color: #94a3b8; }
    .pills { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; }
    .pill { border: 1px solid #2a3444; background: rgba(21,25,33,0.9); color: #cbd5e1; border-radius: 999px; padding: 8px 14px; font-size: 14px; font-weight: 500; }
    .stage { display: flex; gap: 24px; align-items: flex-start; transform: translateY(6px); }
  </style></head><body class="dark">
    <div class="hero">
      <div class="eyebrow">
        <span style="width:12px;height:12px;border-radius:99px;background:linear-gradient(135deg,#38bdf8,#34d399);display:inline-block;"></span>
        SESSION &amp; AGENT REVIVAL
      </div>
      <h1>Revive</h1>
      <p class="sub">Reboot it. Crash it. Restart the terminal daemon. Your allowlisted CLI programs, layouts, named spaces, and exact AI agent conversations come right back.</p>
      <div class="pills">
        <span class="pill">Allowlist-guarded</span>
        <span class="pill">ptyId-first matching</span>
        <span class="pill">Recovery journal</span>
        <span class="pill">Zsh · Bash · Fish</span>
      </div>
    </div>
    <div class="stage">
      ${restorePanelHtml()}
      <div style="margin-top:48px;">${setupPanelHtml()}</div>
    </div>
  </body></html>`
}

function screenshotHtml(theme, heading, sub, leftPanel, rightPanel) {
  const bg = theme === 'dark'
    ? 'linear-gradient(145deg, #0d121a 0%, #0b0e13 100%)'
    : 'linear-gradient(145deg, #eef2f7 0%, #e5ebf3 100%)'
  const fg = theme === 'dark' ? '#f1f5f9' : '#0f172a'
  const muted = theme === 'dark' ? '#94a3b8' : '#475569'
  return `<!doctype html><html><head><meta charset="utf-8"><style>${SHARED_CSS}
    body {
      width: 1280px; height: 800px; background: ${bg};
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      gap: 28px; padding: 40px 56px;
    }
    .cap { text-align: center; display: flex; flex-direction: column; gap: 6px; }
    .cap h2 { font-size: 26px; font-weight: 700; color: ${fg}; letter-spacing: -0.02em; }
    .cap p { font-size: 14px; color: ${muted}; }
    .grid { display: flex; gap: 36px; align-items: flex-start; }
  </style></head><body class="${theme}">
    <div class="cap">
      <h2>${heading}</h2>
      <p>${sub}</p>
    </div>
    <div class="grid">${leftPanel}${rightPanel}</div>
  </body></html>`
}

function render(name, html, width, height, transparent = false) {
  const htmlPath = join(work, `${name}.html`)
  const pngPath = join(work, `${name}.png`)
  const convPath = join(work, `${name}-webp.html`)
  const outPath = join(assetsDir, `${name}.webp`)
  const legacyPngPath = join(assetsDir, `${name}.png`)
  writeFileSync(htmlPath, html, 'utf8')
  const commonFlags = [
    '--headless=new',
    '--no-first-run',
    '--disable-gpu',
    '--hide-scrollbars'
  ]
  execFileSync(
    chromeBin,
    [
      ...commonFlags,
      `--user-data-dir=${join(work, `chrome-${name}`)}`,
      '--force-device-scale-factor=1',
      `--window-size=${width},${height}`,
      ...(transparent ? ['--default-background-color=00000000'] : []),
      `--screenshot=${pngPath}`,
      `file://${htmlPath}`
    ],
    { stdio: 'ignore', timeout: 30_000 }
  )

  const pngB64 = readFileSync(pngPath).toString('base64')
  const quality = transparent ? 0.95 : 0.90
  const convHtml = `<!doctype html><html><body><script>
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      document.body.textContent = c.toDataURL('image/webp', ${quality});
    };
    img.src = 'data:image/png;base64,${pngB64}';
  </script></body></html>`
  writeFileSync(convPath, convHtml, 'utf8')
  const dom = execFileSync(
    chromeBin,
    [
      ...commonFlags,
      `--user-data-dir=${join(work, `chrome-${name}-webp`)}`,
      '--virtual-time-budget=2000',
      '--dump-dom',
      `file://${convPath}`
    ],
    { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 30_000 }
  )
  const match = dom.match(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/)
  if (!match) {
    throw new Error(`Failed to encode WebP for ${name}`)
  }
  const buf = Buffer.from(match[1], 'base64')
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WEBP') {
    throw new Error(`Invalid RIFF/WEBP header for ${name}`)
  }
  writeFileSync(outPath, buf)
  rmSync(legacyPngPath, { force: true })
  const size = statSync(outPath).size
  console.log(`Generated assets/${name}.webp (${width}x${height}, ${size} bytes)`)
}

try {
  render('icon', iconHtml(), 256, 256, true)
  render('cover', coverHtml(), 1600, 1000)
  render(
    'screenshot-dark',
    screenshotHtml(
      'dark',
      'Restore Decisions, Named Spaces & Worktree Clone',
      'Sample fixture data from src/panel.check.ts — exact agent resume, allowlist guard, and idempotent clone plans.',
      restorePanelHtml(),
      spacesClonePanelHtml()
    ),
    1280,
    800
  )
  render(
    'screenshot-light',
    screenshotHtml(
      'light',
      'Interrupted Recovery Journal & Shell Hook Setup',
      'Sample fixture data from src/panel.check.ts — no blind retries after partial failures, plus Zsh, Bash, and Fish hooks.',
      recoveryPanelHtml(),
      setupPanelHtml()
    ),
    1280,
    800
  )
} finally {
  rmSync(work, { recursive: true, force: true })
}
