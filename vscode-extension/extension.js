'use strict';
// ST-Link Auto Debug: for every STM32CubeMX project (.ioc) in the workspace,
// generates the files needed to build, flash and debug it on a real board with
// native OpenOCD + GDB (openocd.cfg, .vscode/tasks.json, .vscode/launch.json),
// and offers to flash/debug when an ST-Link is connected. Runs only in
// workspaces containing a .ioc file; the probe is checked when the project
// opens and, optionally, on kernel USB hotplug events (no polling).
// Without a board, it builds and runs (or debugs) the project in the ACII
// simulator: the course's Renode model of the NUCLEO-F401RE + LED&KEY panel.
const vscode = require('vscode');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const WINDOWS = process.platform === 'win32';
const SCRIPTS = '/usr/share/openocd/scripts';
const USB_SYSFS = '/sys/bus/usb/devices';
const USB_DEV = '/dev/bus/usb';
const SKIP_DIRS = new Set(['node_modules', 'Drivers', 'Middlewares', 'Debug', 'Release', 'build']);
const OPENOCD_LOG = '.vscode/openocd.log';
// Makefile (with startup, linker script, syscalls next to it) that builds a
// CubeMX project that has no build system yet; its output is Debug/<name>.elf.
const STANDALONE_MAKEFILE = path.join(os.homedir(), '.local', 'share', 'stm32-make', 'Makefile');
const SIM_GDB_PORT = 3333; // fixed by the simulator (emulador.PUERTO_GDB)
const SIM_START_TIMEOUT = 120000; // Renode compiles its C# models on first start

function readText(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return undefined; }
}

// tasks.json allows comments and trailing commas; read it without bringing in
// a JSONC parser (the settings API does not expose tasks.json's tasks).
function readJsonc(file) {
  let text = readText(file);
  if (!text) return undefined;
  let out = '';
  let string = false;
  let line = false;
  let block = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (line) {
      if (c === '\n') { line = false; out += c; }
      continue;
    }
    if (block) {
      if (c === '*' && next === '/') { block = false; i++; }
      continue;
    }
    if (string) {
      out += c;
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') string = false;
      continue;
    }
    if (c === '"') { string = true; out += c; continue; }
    if (c === '/' && next === '/') { line = true; i++; continue; }
    if (c === '/' && next === '*') { block = true; i++; continue; }
    out += c;
  }
  try { return JSON.parse(out.replace(/,\s*([}\]])/g, '$1')); } catch { return undefined; }
}

const hex = s => s.toLowerCase().replace(/^0x/, '').padStart(4, '0');

// ---------------------------------------------------------------- probe

// The USB IDs OpenOCD itself drives as an ST-Link, so detection matches it.
function stlinkIds(scripts = SCRIPTS) {
  const ids = new Set();
  const m = /^hla_vid_pid\s+(.+)$/m.exec(readText(path.join(scripts, 'interface/stlink.cfg')) ?? '');
  const t = m ? m[1].trim().split(/\s+/) : [];
  for (let i = 0; i + 1 < t.length; i += 2) ids.add(`${hex(t[i])}:${hex(t[i + 1])}`);
  if (ids.size === 0) {
    for (const p of ['3744', '3748', '374b', '374d', '374e', '374f', '3752', '3753', '3754']) ids.add(`0483:${p}`);
  }
  return ids;
}

function findStlink(ids, root = USB_SYSFS) {
  let names;
  try { names = fs.readdirSync(root); } catch { return undefined; }
  for (const name of names) {
    if (name.includes(':')) continue; // USB interfaces, not devices
    const dir = path.join(root, name);
    const id = `${readText(path.join(dir, 'idVendor'))}:${readText(path.join(dir, 'idProduct'))}`;
    if (!ids.has(id)) continue;
    const bus = readText(path.join(dir, 'busnum'));
    const dev = readText(path.join(dir, 'devnum'));
    return {
      id,
      product: readText(path.join(dir, 'product')) || 'ST-Link',
      node: bus && dev ? path.join(USB_DEV, bus.padStart(3, '0'), dev.padStart(3, '0')) : undefined,
    };
  }
  return undefined;
}

function canOpen(node) {
  if (!node) return true;
  try { fs.accessSync(node, fs.constants.R_OK | fs.constants.W_OK); return true; } catch { return false; }
}

// ---------------------------------------------------------------- projects

function findIocFiles(dir, depth = 2) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isFile() && e.name.endsWith('.ioc')) out.push(path.join(dir, e.name));
    else if (e.isDirectory() && depth > 0 && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) {
      out.push(...findIocFiles(path.join(dir, e.name), depth - 1));
    }
  }
  return out;
}

// A build task the project's .vscode/tasks.json already defines (a standalone
// Makefile, a script...). Projects like that have no Debug/makefile or
// CMakePresets.json, so they used to look like they had no build system: they
// were flashed from a stale ELF and the ACII button never compiled them.
// The task this extension would name ("Build <project>") wins; otherwise any
// build task whose cwd is the project or inside it.
function userBuildTask(project, folder) {
  const json = readJsonc(path.join(folder ?? project.dir, '.vscode', 'tasks.json'));
  const all = Array.isArray(json?.tasks) ? json.tasks : [];
  const group = t => (typeof t?.group === 'string' ? t.group : t?.group?.kind);
  const inside = cwd => typeof cwd === 'string' && isInside(
    path.resolve(project.dir, cwd.replace(/\$\{workspaceFolder\}/g, folder ?? project.dir)),
    project.dir);
  return all.find(t => t?.label === `Build ${project.name}`)
    ?? all.find(t => typeof t?.label === 'string' && group(t) === 'build' && inside(t.options?.cwd));
}

// Everything the generated files need, read from the .ioc and the build files
// CubeMX/CubeIDE produced next to it. `folder` is the workspace folder path.
function readProject(iocFile, folder) {
  const props = {};
  for (const line of (readText(iocFile) ?? '').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) props[line.slice(0, i)] = line.slice(i + 1);
  }
  const dir = path.dirname(iocFile);
  const name = props['ProjectManager.ProjectName'] || path.basename(iocFile, '.ioc');
  const project = {
    ioc: iocFile,
    dir,
    folder: folder ?? dir,
    rel: folder ? path.relative(folder, dir) : '',
    name,
    family: props['Mcu.Family'],
    mcu: props['Mcu.UserName'] || props['Mcu.Name'],
    board: props.board && props.board !== 'custom' ? props.board : undefined,
    build: 'none',
    artifact: name,
  };
  const cmakeLists = readText(path.join(dir, 'CMakeLists.txt'));
  const makefile = readText(path.join(dir, 'Debug', 'makefile'));
  if (cmakeLists && fs.existsSync(path.join(dir, 'CMakePresets.json'))) {
    project.build = 'cmake'; // CubeMX "CMake" toolchain
    project.artifact = /set\s*\(\s*CMAKE_PROJECT_NAME\s+"?([^\s")]+)/i.exec(cmakeLists)?.[1] ?? name;
  } else if (makefile) {
    project.build = 'make'; // STM32CubeIDE managed build
    project.artifact = /^BUILD_ARTIFACT_NAME\s*:=\s*(.+)$/m.exec(makefile)?.[1].trim() ?? name;
  } else {
    const task = userBuildTask(project, folder);
    if (task && !JSON.stringify(task.args ?? []).replace(/\$\{env:HOME\}/g, os.homedir()).includes(STANDALONE_MAKEFILE)) {
      project.build = 'tasks'; // build task already in .vscode/tasks.json
      project.buildTask = task.label;
    } else if (fs.existsSync(path.join(dir, 'Core', 'Src')) && fs.existsSync(STANDALONE_MAKEFILE)) {
      // (also true once this extension, or stm32-init, wrote that task itself)
      // Neither CubeIDE (Debug/makefile appears only after its first build) nor
      // CMake files exist yet: a fresh project. Build it with the shared
      // standalone makefile, so the very first compile works and creates the ELF.
      project.build = 'standalone';
    }
  }
  return project;
}

// The path with symlinks resolved, or just absolute if it does not exist.
function realPath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// STM32CubeIDE writes the project's absolute path into Debug/makefile (the
// linker script, -T"/home/.../proj/STM32F401RETX_FLASH.ld"), so the makefile
// breaks once the project is somewhere else. Built on Windows, make fails here
// with "multiple target patterns" (it reads the C:\ drive's colon); moved to
// another folder or machine, with "No rule to make target". Each such path is
// replaced by the relative path, from Debug/, of the longest tail of it that
// exists in the project. A path that still exists is kept, unless it is in
// another copy of this project (a folder of the same name elsewhere: the
// project was copied, not moved). Returns the replacements made ([] if none),
// writing the file only if there were any.
function fixMakefilePaths(projectDir) {
  const file = path.join(projectDir, 'Debug', 'makefile');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const here = realPath(projectDir);
  const fixes = [];
  const relative = (abs, parts) => {
    for (let i = 0; i < parts.length; i++) {
      const target = path.join(projectDir, ...parts.slice(i));
      if (!fs.existsSync(target)) continue;
      const rel = path.relative(path.dirname(file), target).split(path.sep).join('/');
      fixes.push(`${abs} -> ${rel}`);
      return rel;
    }
    return abs;
  };
  const elsewhere = abs => {
    if (!fs.existsSync(abs)) return true;
    const real = realPath(abs);
    return !isInside(real, here) && real.split(path.sep).includes(path.basename(here));
  };
  const fixed = text
    .replace(/\b[A-Za-z]:\\[^\s"'$()]+/g, win => relative(win, win.split('\\').slice(1).filter(Boolean)))
    .replace(/(?<=^|[\s"'=,])\/[^\s"'$(),:]+/gm, abs => elsewhere(abs) ? relative(abs, abs.split('/').filter(Boolean)) : abs);
  if (fixes.length) fs.writeFileSync(file, fixed);
  return fixes;
}

// Objects in Debug/ compiled somewhere else (on Windows, or before the project
// was moved or copied): their debug info names sources that are not these, so
// the debugger cannot show the code, and make may keep them even after the
// sources change. Deletes them with their .d/.su/.cyclo so the next build
// compiles everything here. Returns how many objects were deleted.
function removeForeignObjects(projectDir) {
  const debug = realPath(path.join(projectDir, 'Debug'));
  const objects = [];
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.o')) objects.push(p);
    }
  };
  walk(path.join(projectDir, 'Debug'));
  let removed = 0;
  for (const o of objects) {
    let text;
    try { text = fs.readFileSync(o).toString('utf8'); } catch { continue; }
    // A Windows directory in the debug strings: "C:\ST\STM32CubeIDE..." from
    // gcc, "C:/Users/.../Debug" from the assembler. Or the directory make ran
    // in (DW_AT_comp_dir, "/home/.../proj/Debug"), when it is another Debug/.
    const windows = /[A-Za-z]:[\\/][\w .-]+[\\/]/.test(text);
    const moved = [...text.matchAll(/(?:\/[^\0/]+)+\/Debug(?=\0)/g)].some(m => realPath(m[0]) !== debug);
    if (!windows && !moved) continue;
    for (const ext of ['.o', '.d', '.su', '.cyclo']) {
      try { fs.unlinkSync(o.slice(0, -2) + ext); } catch { /* not there */ }
    }
    removed++;
  }
  return removed;
}

// Mcu.Family "STM32F4" -> stm32f4x.cfg; "STM32L0" -> stm32l0.cfg.
function targetCfg(family, scripts = SCRIPTS) {
  if (!family) return undefined;
  const base = family.toLowerCase();
  return [`${base}x.cfg`, `${base}.cfg`].find(c => fs.existsSync(path.join(scripts, 'target', c)));
}

// Newest mtime among files under dir accepted by test, skipping build output.
function newest(dir, test, depth, skip = SKIP_DIRS) {
  let best;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return best; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    let found;
    if (e.isFile() && test(e.name)) {
      try { found = { file: p, mtime: fs.statSync(p).mtimeMs }; } catch { /* vanished */ }
    } else if (e.isDirectory() && depth > 0 && !e.name.startsWith('.') && !skip.has(e.name)) {
      found = newest(p, test, depth - 1, skip);
    }
    if (found && (!best || found.mtime > best.mtime)) best = found;
  }
  return best;
}

// The ELF, relative to the project directory.
function elfRel(project) {
  if (project.build === 'make' || project.build === 'standalone') return path.join('Debug', `${project.artifact}.elf`);
  if (project.build === 'cmake') return path.join('build', 'Debug', `${project.artifact}.elf`);
  const found = newest(project.dir, n => n.endsWith('.elf'), 3, new Set(['node_modules']));
  return found ? path.relative(project.dir, found.file) : path.join('Debug', `${project.name}.elf`);
}

function elfIsStale(project) {
  const elf = path.join(project.dir, elfRel(project));
  const src = newest(project.dir, n => /\.(c|cpp|h|hpp|s|ld|ioc)$/i.test(n), 4);
  try { return !!src && src.mtime > fs.statSync(elf).mtimeMs; } catch { return false; }
}

function labels(project) {
  return {
    build: `Build ${project.name}`,
    flash: `Flash ${project.name} (ST-Link)`,
    debug: `Debug ${project.name} (ST-Link)`,
    simDebug: `Debug ${project.name} (ACII Simulator)`,
  };
}

function projectForDebugConfiguration(projects, cfg, folder) {
  const simulator = / \(ACII Simulator\)$/.test(cfg.name ?? '');
  const candidates = projects.filter(p => labels(p)[simulator ? 'simDebug' : 'debug'] === cfg.name);
  if (candidates.length < 2) return candidates[0];

  const workspace = folder?.uri?.fsPath ?? candidates[0].folder;
  for (const raw of [cfg.cwd, cfg.program]) {
    if (typeof raw !== 'string' || !raw) continue;
    const expanded = raw.replace(/\$\{workspaceFolder\}/g, workspace ?? '');
    const target = realPath(path.resolve(path.isAbsolute(expanded) ? expanded : path.join(workspace ?? '', expanded)));
    const match = candidates.find(p => target === realPath(p.dir)
      || target === realPath(path.resolve(p.dir, elfRel(p))));
    if (match) return match;
  }
  return candidates[0];
}

// The tasks.json / launch.json entries for a project, with ${workspaceFolder}
// paths so the files stay valid if the project folder moves.
function entries(project, s) {
  const P = (...parts) => ['${workspaceFolder}', project.rel, ...parts].filter(Boolean).join('/');
  const l = labels(project);
  const elf = P(...elfRel(project).split(path.sep));
  const cfg = P('openocd.cfg');
  const quiet = 'tcl_port disabled; telnet_port disabled';
  const tasks = [];
  if (project.build === 'make') {
    tasks.push({
      label: l.build,
      type: 'process',
      command: s.makeCommand,
      args: [`-j${os.cpus().length}`, 'all'],
      options: {
        cwd: P('Debug'),
        ...(s.buildPath?.length ? { env: { PATH: [...s.buildPath, '${env:PATH}'].join(path.delimiter) } } : {}),
      },
      group: 'build',
      problemMatcher: { base: '$gcc', fileLocation: ['autoDetect', P('Debug')] },
    });
  } else if (project.build === 'standalone') {
    tasks.push({
      label: l.build,
      type: 'process',
      command: s.makeCommand,
      args: ['-f', STANDALONE_MAKEFILE, `-j${os.cpus().length}`, 'all'],
      options: {
        cwd: P(),
        ...(s.buildPath?.length ? { env: { PATH: [...s.buildPath, '${env:PATH}'].join(path.delimiter) } } : {}),
      },
      group: 'build',
      problemMatcher: { base: '$gcc', fileLocation: ['relative', P()] },
    });
  } else if (project.build === 'cmake') {
    tasks.push({
      label: l.build,
      type: 'process',
      command: 'bash',
      args: ['-c', `{ test -f build/Debug/CMakeCache.txt || ${s.cubeCommand} cmake --preset Debug; } && ${s.cubeCommand} cmake --build --preset Debug`],
      options: { cwd: P() },
      group: 'build',
      problemMatcher: { base: '$gcc', fileLocation: ['autoDetect', P('build', 'Debug')] },
    });
  }
  const built = project.build !== 'none';
  const buildTask = project.buildTask ?? l.build;
  tasks.push({
    label: l.flash,
    type: 'process',
    command: s.openocdPath,
    args: ['-f', cfg, '-c', `gdb_port disabled; ${quiet}`, '-c', `program {${elf}} verify reset exit`],
    options: { cwd: P() },
    ...(built ? { dependsOn: buildTask } : {}),
    problemMatcher: [],
  });
  // GDB starts OpenOCD itself over a pipe: no TCP port to collide, OpenOCD
  // exits with the session, and paths with spaces survive. In pipe mode
  // OpenOCD prints nothing, so its log goes to a file the extension reports.
  const launch = {
    ...remoteLaunch(l.debug, elf, P(), s,
      `| ${s.openocdPath} -c "gdb_port pipe; ${quiet}; log_output {\${workspaceFolder}/${OPENOCD_LOG}}" -f "${cfg}"`),
    ...(built ? { preLaunchTask: buildTask } : {}),
    postRemoteConnectCommands: [
      { text: 'monitor reset halt', description: 'Halt the MCU' },
      { text: 'load', description: 'Flash the ELF' },
      { text: 'monitor reset halt', description: 'Restart from reset' },
    ],
  };
  // F5 on this entry doesn't connect by itself: the extension intercepts it
  // and builds, opens (or restarts) the simulator and attaches, as the ACII
  // button does with Debug ticked, so it also works after the panel closed.
  const configurations = [launch];
  if (findSimulator(s.simulatorPath)) configurations.push(simulatorLaunch({ ...project, dir: P() }, elf, s));
  return { tasks, launch, configurations };
}

// IntelliSense settings for cpptools: the include paths and defines STM32CubeIDE
// has for the Debug build (.cproject), so hover, go-to-definition and the
// doc comments of the project's own headers (TM1638.h...) work without CubeIDE.
// The .cproject paths are relative to Debug/; without it, the usual HAL ones.
function cppProperties(project) {
  const P = (...parts) => ['${workspaceFolder}', project.rel, ...parts].filter(Boolean).join('/');
  const cproject = readText(path.join(project.dir, '.cproject')) ?? '';
  const start = cproject.search(/<configuration\b[^>]*\bname="Debug"/);
  const block = start < 0 ? '' : cproject.slice(start, cproject.indexOf('</configuration>', start));
  const values = kind => {
    const m = new RegExp(`<option\\b[^>]*c\\.compiler\\.option\\.${kind}"[^>]*>([\\s\\S]*?)</option>`).exec(block);
    return m ? [...m[1].matchAll(/<listOptionValue\b[^>]*\bvalue="([^"]*)"/g)].map(v => v[1]) : [];
  };
  let include = values('includepaths')
    .filter(v => !v.includes('${'))
    .map(v => path.posix.normalize(path.posix.join('Debug', v.replace(/\\/g, '/'))));
  const defines = values('definedsymbols');
  if (!include.length) {
    const fam = (project.family ?? '').toUpperCase();
    include = ['Core/Inc', `Drivers/${fam}xx_HAL_Driver/Inc`, `Drivers/${fam}xx_HAL_Driver/Inc/Legacy`,
      `Drivers/CMSIS/Device/ST/${fam}xx/Include`, 'Drivers/CMSIS/Include']
      .filter(d => fs.existsSync(path.join(project.dir, d)));
    defines.push('USE_HAL_DRIVER');
  }
  const gcc = which('arm-none-eabi-gcc');
  return JSON.stringify({
    configurations: [{
      name: project.name,
      includePath: include.map(d => P(d)),
      defines,
      ...(gcc ? { compilerPath: gcc } : {}),
      cStandard: 'gnu11',
      intelliSenseMode: 'linux-gcc-arm',
    }],
    version: 4,
  }, null, 2) + '\n';
}

function openocdCfg(project, target) {
  const what = [project.mcu, project.board].filter(Boolean).join(', ');
  return `# OpenOCD setup for ${project.name}${what ? ` (${what})` : ''}, generated by ST-Link Auto Debug.\n` +
    '# Used by the Flash/Debug task and launch configuration; edit freely, it is not overwritten.\n' +
    'source [find interface/stlink.cfg]\n' +
    `source [find target/${target}]\n`;
}

// Adds missing entries; replaces an entry only while it is exactly what this
// extension last wrote (`written` maps key -> JSON), so user edits are kept.
function mergeEntries(current, desired, key, written, scope) {
  const out = Array.isArray(current) ? current.slice() : [];
  const added = [];
  const updated = [];
  for (const d of desired) {
    const id = `${scope}:${d[key]}`;
    const json = JSON.stringify(d);
    const i = out.findIndex(e => e && e[key] === d[key]);
    if (i < 0) {
      out.push(d);
      added.push(d[key]);
    } else if (JSON.stringify(out[i]) === written[id] && written[id] !== json) {
      out[i] = d;
      updated.push(d[key]);
    } else {
      continue;
    }
    written[id] = json;
  }
  return { out, changed: added.length + updated.length > 0, added, updated };
}

// What apply() found to change, for a prompt: "add openocd.cfg and update
// “Debug x (ST-Link)” in .vscode/launch.json". `onlyUpdates`: nothing is new,
// only entries this extension wrote earlier (and nobody edited) change.
function describeChanges(changes) {
  const quote = names => names.map(n => `“${n}”`).join(', ');
  const adds = changes.filter(c => c.added.length).map(c => c.newFile ? c.file : `${quote(c.added)} to ${c.file}`);
  const updates = changes.filter(c => c.updated.length).map(c => `${quote(c.updated)} in ${c.file}`);
  const text = [adds.length ? `add ${adds.join(', ')}` : '', updates.length ? `update ${updates.join(', ')}` : '']
    .filter(Boolean).join(' and ');
  return { text, onlyUpdates: !adds.length };
}

// The full path of a command (a path or a name looked up in PATH), or
// undefined. On Windows also with the PATHEXT extensions (.exe...).
function which(cmd) {
  const exts = WINDOWS ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)] : [''];
  const found = p => exts.map(e => p + e).find(f => {
    try { return fs.statSync(f).isFile() && (WINDOWS || (fs.accessSync(f, fs.constants.X_OK), true)); } catch { return false; }
  });
  if (path.isAbsolute(cmd) || cmd.includes('/') || cmd.includes(path.sep)) return found(cmd);
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  if (!WINDOWS) dirs.push('/usr/bin', '/usr/local/bin');
  for (const dir of dirs) {
    const p = found(path.join(dir, cmd));
    if (p) return p;
  }
  return undefined;
}

// The tools/bin folder of STM32CubeIDE's newest plugin whose name starts with
// `prefix` (its GNU Tools for STM32, its make), or undefined. CubeIDE installs
// in C:\ST\STM32CubeIDE_x\STM32CubeIDE on Windows, ~/st or /opt/st on Linux.
function cubeIdeBin(prefix, home = os.homedir()) {
  const pluginDirs = [];
  const add = (parent, sub) => {
    let names;
    try { names = fs.readdirSync(parent); } catch { return; }
    for (const n of names) if (/^stm32cubeide/i.test(n)) pluginDirs.push(path.join(parent, n, ...sub, 'plugins'));
  };
  if (WINDOWS) {
    for (const drive of new Set([process.env.SystemDrive || 'C:', 'C:'])) add(`${drive}\\ST`, ['STM32CubeIDE']);
  } else {
    add(path.join(home, 'st'), []);
    add('/opt/st', []);
    pluginDirs.push('/Applications/STM32CubeIDE.app/Contents/Eclipse/plugins');
  }
  const bins = [];
  for (const dir of pluginDirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const bin = path.join(dir, n, 'tools', 'bin');
      if (n.startsWith(prefix) && fs.existsSync(bin)) bins.push(bin);
    }
  }
  return bins.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop();
}

const GNU_TOOLS = 'com.st.stm32cube.ide.mcu.externaltools.gnu-tools-for-stm32';
const CUBE_MAKE = 'com.st.stm32cube.ide.mcu.externaltools.make';

// The commands and the PATH additions to build and debug with: the configured
// ones, or, when a default is not installed, STM32CubeIDE's own (on Windows
// that is the usual case: there is no stm32-make or /usr/bin/gdb).
function resolveTools(c) {
  const gnu = cubeIdeBin(GNU_TOOLS);
  const exe = WINDOWS ? '.exe' : '';
  let gdbPath = c.gdbPath;
  if (!which(gdbPath) && gdbPath === '/usr/bin/gdb') {
    gdbPath = (gnu && which(path.join(gnu, `arm-none-eabi-gdb${exe}`)))
      ?? which('arm-none-eabi-gdb') ?? which('gdb-multiarch') ?? which('gdb') ?? gdbPath;
  }
  let makeCommand = c.makeCommand;
  const buildPath = [];
  if (!which(makeCommand) && makeCommand === 'stm32-make') {
    const make = cubeIdeBin(CUBE_MAKE);
    makeCommand = (make && which(path.join(make, `make${exe}`))) ?? 'make';
    // The makefile calls arm-none-eabi-gcc, and CubeIDE's make on Windows its
    // own rm/sh: both bin folders go first in the build task's PATH.
    buildPath.push(...[gnu, make].filter(Boolean));
  }
  return { gdbPath, makeCommand, buildPath };
}

// newlib's headers (stdint.h...) for clangd: from CubeIDE's GNU Tools for
// STM32, or a system arm-none-eabi-gcc.
function newlibInclude() {
  const gnu = cubeIdeBin(GNU_TOOLS);
  const gcc = which('arm-none-eabi-gcc');
  return [gnu && path.join(gnu, '..', 'arm-none-eabi', 'include'),
    gcc && path.join(path.dirname(gcc), '..', 'arm-none-eabi', 'include'),
    '/usr/arm-none-eabi/include', '/usr/lib/arm-none-eabi/include']
    .filter(Boolean).map(d => path.normalize(d)).find(d => fs.existsSync(path.join(d, 'stdint.h')));
}

// The CPU flags CubeIDE uses by default for each family, for a project not
// built yet (once built, the flags are read from Debug/**/subdir.mk).
function cpuFlags(family) {
  const f = (family ?? '').toUpperCase();
  if (/^STM32(F0|G0|L0|C0|U0)/.test(f)) return ['-mcpu=cortex-m0plus', '-mfloat-abi=soft'];
  if (/^STM32(F1|F2|L1)/.test(f)) return ['-mcpu=cortex-m3', '-mfloat-abi=soft'];
  if (/^STM32(F7|H7)/.test(f)) return ['-mcpu=cortex-m7', '-mfpu=fpv5-d16', '-mfloat-abi=hard'];
  if (/^STM32(L5|U5|H5|WBA)/.test(f)) return ['-mcpu=cortex-m33', '-mfpu=fpv5-sp-d16', '-mfloat-abi=hard'];
  return ['-mcpu=cortex-m4', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard']; // F3, F4, G4, L4, WB...
}

// compile_commands.json for clangd (the STM32Cube clangd extension, which
// replaces the C/C++ extension's IntelliSense): without it clangd finds none
// of the HAL headers, so nothing resolves and errors only show when building.
// The flags are those of the Debug build, compiled for the MCU by clang.
// Only for CubeIDE makefile projects: CMake writes its own.
function compileCommands(project) {
  const debug = path.join(project.dir, 'Debug');
  let flags;
  let dir = project.dir;
  const core = path.join(debug, 'Core', 'Src', 'subdir.mk');
  const mk = fs.existsSync(core) ? core : newest(debug, n => n === 'subdir.mk', 4, new Set())?.file;
  const line = mk && /^\s*arm-none-eabi-gcc\s+"\$<"(.*)$/m.exec(readText(mk) ?? '')?.[1];
  if (line) {
    // Exactly the build's flags; its -I paths are relative to Debug/, where make runs.
    dir = debug;
    flags = (line.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [])
      .map(a => a.replace(/"/g, ''))
      .filter(a => /^-(mcpu|mfpu|mfloat-abi|mthumb|std|D|I|W)/.test(a) && !a.startsWith('-Wl'));
  } else {
    const props = JSON.parse(cppProperties(project)).configurations[0];
    const rel = p => p.replace(/^\$\{workspaceFolder\}\/?/, '').split('/').slice(project.rel ? project.rel.split(path.sep).length : 0).join('/');
    // A standalone-built project has no .cproject defines: take the device
    // define (-DSTM32F401xE...) from the makefile that really builds it, or
    // stm32f4xx.h stops with "select the target device".
    const extra = project.build === 'standalone'
      ? [...new Set((/^CFLAGS\s*:=([\s\S]*?)(?<!\\)\n/m.exec(readText(STANDALONE_MAKEFILE) ?? '')?.[1] ?? '').match(/-D\w+/g) ?? [])]
      : [];
    flags = [...cpuFlags(project.family), '-mthumb', '-std=gnu11', '-Wall',
      ...new Set([...props.defines.map(d => `-D${d}`), ...extra]), ...props.includePath.map(p => `-I${rel(p) || '.'}`)];
  }
  const libc = newlibInclude();
  const args = ['clang', '--target=arm-none-eabi', ...flags, ...(libc ? ['-isystem', libc] : [])];
  const sources = [];
  const walk = (d, depth) => {
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth > 0 && !e.name.startsWith('.') && !['Debug', 'Release', 'build', 'node_modules'].includes(e.name)) walk(p, depth - 1);
      } else if (/\.(c|cpp)$/i.test(e.name)) sources.push(p);
    }
  };
  walk(project.dir, 8);
  return JSON.stringify(sources.sort().map(file => ({ directory: dir, file, arguments: [...args, '-c', file] })), null, 1) + '\n';
}

// Rewrites the project's compile_commands.json if compileCommands wrote it
// (every entry is clang for arm-none-eabi) and it no longer matches: the
// project was moved (its paths are absolute), sources were added or removed,
// or the first build replaced the .cproject flags. One written by anything
// else is left alone. True if rewritten.
function refreshCompileCommands(project) {
  if (project.build !== 'make' && project.build !== 'standalone') return false;
  const file = path.join(project.dir, 'compile_commands.json');
  const current = readText(file);
  if (current === undefined) return false;
  let db;
  try { db = JSON.parse(current); } catch { return false; }
  if (!Array.isArray(db) || !db.length || !db.every(e => e.arguments?.[0] === 'clang' && e.arguments[1] === '--target=arm-none-eabi')) return false;
  const desired = compileCommands(project);
  if (desired.trim() === current) return false;
  fs.writeFileSync(file, desired);
  return true;
}

// ---------------------------------------------------------------- simulator

// The ACII simulator's launcher (simulador-acii.sh, which finds a Python with
// Tk 8.6 and keeps its state inside the package), or panel.py. `configured`
// may name either, or the package / Panel_py folder. Otherwise it is found
// from the menu entry its installer writes, then the usual unpack places.
function findSimulator(configured, home = os.homedir()) {
  const launchers = dir => [path.join(dir, 'simulador-acii.sh'), path.join(dir, 'Panel_py', 'simulador-acii.sh'),
    path.join(dir, 'panel.py'), path.join(dir, 'Panel_py', 'panel.py')];
  const candidates = [];
  if (configured) {
    const p = configured.replace(/^~(?=\/|$)/, home);
    candidates.push(p, ...launchers(p));
  } else {
    for (const d of [path.join(home, '.local/share/applications'), '/usr/share/applications', '/usr/local/share/applications']) {
      const exec = /^Exec=(.+)$/m.exec(readText(path.join(d, 'acii-simulador.desktop')) ?? '')?.[1];
      if (exec) candidates.push(exec.trim().replace(/^"|"$/g, '').replace(/\s+%\w$/, ''));
    }
    for (const d of ['Downloads', 'Descargas', '', 'Applications', 'Aplicaciones']) {
      candidates.push(...launchers(path.join(home, d, 'ACII_Simulador')));
    }
  }
  // Windows cannot run the .sh launcher: there it is panel.py, through Python.
  return candidates.find(c => (WINDOWS ? /\.py$/ : /\.(sh|py)$/).test(c) && fs.existsSync(c));
}

// GDB attaches to the simulator's GDB server; the simulator was started
// halted at reset ("Esperar al depurador") until GDB attaches.
function simulatorLaunch(project, elf, s) {
  return remoteLaunch(labels(project).simDebug, elf, project.dir, s, `localhost:${SIM_GDB_PORT}`);
}

// A cppdbg launch that connects GDB to `server` (host:port, or "| command"
// for a pipe). It stops only at the user's breakpoints: an automatic stop at
// main (a tbreak the debug adapter doesn't know) is reported as an exception.
// The target waits at reset until then, so even breakpoints in the startup
// code are hit. cppdbg must make the connection itself, via
// miDebuggerServerAddress: when it is done with customLaunchSetupCommands
// instead, cppdbg takes the program for a local process and pauses it with
// `kill -INT <pid>`, which never reaches the MCU, so Pause, and breakpoints
// added while it runs, did nothing.
function remoteLaunch(name, elf, cwd, s, server) {
  return {
    name,
    type: 'cppdbg',
    request: 'launch',
    program: elf,
    cwd,
    MIMode: 'gdb',
    miDebuggerPath: s.gdbPath,
    // cppdbg on an ARM64 host otherwise fails with "Specified argument was
    // out of the range of valid values. (Parameter 'arch')".
    targetArchitecture: 'arm',
    miDebuggerServerAddress: server,
    setupCommands: [{ text: '-enable-pretty-printing', ignoreFailures: true }],
  };
}

// ------------------------------------------------- stepping in the simulator

// The port of the Renode monitor of the simulator we started: the panel gives
// Renode `--port N` (the first free one from 1234) and its script is simula.resc.
function renodeMonitorPort() {
  let pids;
  try { pids = fs.readdirSync('/proc').filter(n => /^\d+$/.test(n)); } catch { return undefined; } // not Linux
  for (const pid of pids) {
    let argv;
    try { argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0'); } catch { continue; }
    const i = argv.indexOf('--port');
    if (i >= 0 && argv.some(a => /renode$/.test(a)) && argv.some(a => a.endsWith('simula.resc'))) return Number(argv[i + 1]);
  }
  return undefined;
}

// Sends monitor commands to Renode, resolves with each one's output.
function renodeMonitor(port, commands) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const outputs = [];
    let buf = '';
    sock.setTimeout(4000, () => { sock.destroy(); reject(new Error('Renode monitor timed out')); });
    sock.on('error', reject);
    sock.on('data', d => { buf += d.toString('latin1'); });
    sock.on('connect', async () => {
      const send = async c => { buf = ''; sock.write(c + '\r\n'); await new Promise(r => setTimeout(r, 250)); return buf.replace(/\x1b\[[0-9;]*m/g, ''); };
      try {
        await send('');
        for (const c of commands) outputs.push(await send(c));
        sock.end();
        resolve(outputs);
      } catch (e) { sock.destroy(); reject(e); }
    });
  });
}

// Address of the HAL tick counter in an ELF, from GDB: "…at address 0x20000094."
function uwTickAddress(gdbPath, elf) {
  return new Promise(resolve => {
    const p = spawn(gdbPath, ['-batch', '-nx', '-ex', 'info address uwTick', elf]);
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.on('error', () => resolve(undefined));
    p.on('close', () => resolve(/at address (0x[0-9a-f]+)/i.exec(out)?.[1]));
  });
}

// ---------------------------------------------------------------- extension

let stopSimulatorOnExit; // set by activate: closes the simulator panel we started

function activate(context) {
  const log = vscode.window.createOutputChannel('ST-Link Auto Debug', { log: true });
  const ids = stlinkIds();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'stlinkAutodebug.debug';
  status.tooltip = 'Build, flash & debug an STM32 project on this board';
  // The simulator's Run button and, next to it, the "debug" checkbox. With ids
  // (so each can be shown/hidden on its own from the status bar's menu) and a
  // high priority: at the end of the left side they were cut off when the
  // status bar was full.
  const simStatus = vscode.window.createStatusBarItem('stlinkAutodebug.simulator', vscode.StatusBarAlignment.Left, 1000);
  simStatus.name = 'ACII Simulator: Run';
  simStatus.command = 'stlinkAutodebug.simulate';
  const simDebugStatus = vscode.window.createStatusBarItem('stlinkAutodebug.simulatorDebug', vscode.StatusBarAlignment.Left, 999);
  simDebugStatus.name = 'ACII Simulator: Debug checkbox';
  simDebugStatus.command = 'stlinkAutodebug.toggleSimulatorDebug';
  const config = () => vscode.workspace.getConfiguration('stlinkAutodebug');
  const rawSettings = () => {
    const c = config();
    return {
      onConnect: c.get('onConnect'),
      generateFiles: c.get('generateFiles'),
      openocdPath: c.get('openocdPath'),
      gdbPath: c.get('gdbPath'),
      makeCommand: c.get('makeCommand'),
      buildPath: [],
      cubeCommand: c.get('cubeCommand'),
      simulatorPath: c.get('simulator.path'),
      simulatorDebug: c.get('simulator.debug'),
      stopAtMain: c.get('stopAtMain'),
      advanceTimeMs: c.get('advanceTimeMs'),
      autoAdvanceSteps: c.get('autoAdvanceSteps'),
      heldStepRate: c.get('heldStepRate'),
    };
  };
  const settings = () => {
    const s = rawSettings();
    return { ...s, ...resolveTools(s) };
  };
  const sessions = new Map(); // debug session id -> start time
  const simSessions = new Set(); // our debug sessions attached to the ACII simulator
  let current; // device node of the probe last seen, so a replug asks again
  let watchers = [];
  let timer;
  let flashDone; // listener for the running Flash task
  let sim; // the simulator panel we started: { proc, listeners, monitor (Renode's port) }
  let simBusy = false; // a build/start is in progress
  let simAttaching = false; // simulate() is starting the session itself
  const running = new Set(); // ids of debug sessions whose program is running
  let lastStep = 0; // when the step keys last stepped

  const iocWatcher = vscode.workspace.createFileSystemWatcher('**/*.ioc');
  // CubeMX writes the .ioc first; the build system appears later (CubeIDE's
  // Debug/makefile on first build, or the CMake files on code generation).
  const buildWatcher = vscode.workspace.createFileSystemWatcher('**/{Debug/makefile,CMakePresets.json}', false, false, true);
  const resync = uri => {
    const dir = path.basename(path.dirname(uri.fsPath)) === 'Debug' ? path.dirname(path.dirname(uri.fsPath)) : path.dirname(uri.fsPath);
    const ioc = uri.fsPath.endsWith('.ioc') ? uri.fsPath : findIocFiles(dir, 0)[0];
    if (ioc) setUp([projectFor(ioc)].filter(Boolean), false).catch(e => log.appendLine(`setup error: ${e.message}`));
  };

  context.subscriptions.push(
    log, status, simStatus, simDebugStatus, iocWatcher, buildWatcher,
    iocWatcher.onDidCreate(resync),
    buildWatcher.onDidCreate(resync),
    buildWatcher.onDidCreate(uri => fixMakefile(path.dirname(path.dirname(uri.fsPath)))),
    // CubeIDE regenerates it on every build there.
    buildWatcher.onDidChange(uri => fixMakefile(path.dirname(path.dirname(uri.fsPath)))),
    { dispose: () => { clearTimeout(timer); stopWatching(); flashDone?.dispose(); closeSimulator(); } },
    vscode.commands.registerCommand('stlinkAutodebug.debug', () => run('debug')),
    vscode.commands.registerCommand('stlinkAutodebug.flash', () => run('flash')),
    vscode.commands.registerCommand('stlinkAutodebug.setup', () => setUp(allProjects(), true)),
    vscode.commands.registerCommand('stlinkAutodebug.simulate', () => simulate()),
    vscode.commands.registerCommand('stlinkAutodebug.simulateRun', () => simulate(undefined, false)),
    vscode.commands.registerCommand('stlinkAutodebug.simulateDebug', () => simulate(undefined, true)),
    vscode.commands.registerCommand('stlinkAutodebug.toggleSimulatorDebug', () => setSimulatorDebug(!settings().simulatorDebug)),
    vscode.commands.registerCommand('stlinkAutodebug.simulatorDebugOn', () => setSimulatorDebug(true)),
    vscode.commands.registerCommand('stlinkAutodebug.simulatorDebugOff', () => setSimulatorDebug(false)),
    vscode.commands.registerCommand('stlinkAutodebug.stopSimulator', () => closeSimulator()),
    vscode.commands.registerCommand('stlinkAutodebug.advanceTime', () => advanceTime()),
    vscode.commands.registerCommand('stlinkAutodebug.heldStepOver', () => heldStep('stepOver')),
    vscode.commands.registerCommand('stlinkAutodebug.heldStepInto', () => heldStep('stepInto')),
    vscode.commands.registerCommand('stlinkAutodebug.heldStepOut', () => heldStep('stepOut')),
    // Whether each session's program is running or stopped, from the debug
    // protocol itself: the step keys must not send a step while one is still
    // in flight.
    vscode.debug.registerDebugAdapterTrackerFactory('cppdbg', {
      createDebugAdapterTracker(session) {
        return {
          onWillReceiveMessage(m) {
            if (m.type === 'request' && ['next', 'stepIn', 'stepOut', 'continue', 'stepBack', 'reverseContinue'].includes(m.command)) running.add(session.id);
          },
          onDidSendMessage(m) {
            if (m.type !== 'event') return;
            if (m.event === 'stopped') running.delete(session.id);
            else if (m.event === 'continued') running.add(session.id);
          },
          onExit() { running.delete(session.id); },
        };
      },
    }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('stlinkAutodebug.watchUsb')) syncWatching();
      if (e.affectsConfiguration('stlinkAutodebug.simulator')) showSimStatus();
    }),
    vscode.debug.onDidStartDebugSession(s => {
      if (s.configuration.type === 'cppdbg' && / \(ST-Link\)$/.test(s.configuration.name)) sessions.set(s.id, Date.now());
    }),
    vscode.debug.onDidTerminateDebugSession(s => { simSessions.delete(s); reportOpenocd(s); }),
    vscode.debug.onDidStartDebugSession(s => { if (/ \(ACII Simulator\)$/.test(s.name)) simSessions.add(s); }),
    // A step in the simulator over code that waits for time (while (!tickPass()),
    // HAL_Delay) never ends: GDB single-steps nanoseconds of simulated time
    // per step and the wait needs milliseconds. While a step stays pending,
    // push uwTick forward through the Renode monitor, like Advance Program Time.
    vscode.debug.registerDebugAdapterTrackerFactory('cppdbg', {
      createDebugAdapterTracker(session) {
        if (!/ \(ACII Simulator\)$/.test(session.name)) return undefined;
        let pending;
        let addr; // uwTick in this session's ELF
        const stop = () => { if (pending) { clearInterval(pending.timer); clearTimeout(pending.delay); pending = undefined; } };
        const push = async () => {
          const st = settings();
          const port = sim?.monitor ?? renodeMonitorPort();
          addr ??= await uwTickAddress(st.gdbPath, session.configuration.program);
          if (!pending || !port || !addr) return;
          try {
            const [read] = await renodeMonitor(port, [`sysbus ReadDoubleWord ${addr}`]);
            const now = parseInt(read.match(/0x[0-9a-f]+/gi)?.pop() ?? '', 16); // after the echoed command
            if (!Number.isNaN(now) && pending) {
              await renodeMonitor(port, [`sysbus WriteDoubleWord ${addr} ${now + Math.round(st.advanceTimeMs)}`]);
              log.appendLine(`step still running: advanced uwTick by ${st.advanceTimeMs} ms`);
            }
          } catch (e) { log.appendLine(`step still running, could not advance time: ${e.message}`); }
        };
        return {
          onWillReceiveMessage(m) {
            if (m.type !== 'request' || !['next', 'stepIn', 'stepOut'].includes(m.command) || !settings().autoAdvanceSteps) return;
            stop();
            const mine = { timer: undefined, delay: undefined };
            pending = mine;
            mine.delay = setTimeout(() => {
              if (pending !== mine) return;
              mine.timer = setInterval(push, 500);
              push();
            }, 1500);
          },
          onDidSendMessage(m) {
            if (m.type === 'event' && ['stopped', 'terminated', 'exited'].includes(m.event)) stop();
          },
          onExit: stop,
        };
      },
    }),
    // Every way of starting one of our sessions (the commands, F5 on the
    // launch.json entry) passes through here, before breakpoints are sent.
    vscode.debug.registerDebugConfigurationProvider('cppdbg', {
      resolveDebugConfiguration(folder, cfg) {
        // A simulator entry started from launch.json (F5, Restart) has no
        // simulator behind it yet: start one and attach from simulate().
        if (/ \(ACII Simulator\)$/.test(cfg.name ?? '') && !simAttaching) {
          const project = projectForDebugConfiguration(allProjects(), cfg, folder);
          simulate(project, true);
          return undefined;
        }
        if (/ \((ST-Link|ACII Simulator)\)$/.test(cfg.name ?? '')) stopAtMain(settings());
        // Before the preLaunchTask builds it.
        const project = projectForDebugConfiguration(allProjects(), cfg, folder);
        if (project) fixMakefile(project.dir);
        return cfg;
      },
    }),
  );

  for (const p of allProjects()) fixMakefile(p.dir);
  setUp(allProjects(), false).catch(e => log.appendLine(`setup error: ${e.message}`));
  syncWatching();
  check();
  showSimStatus();
  vscode.commands.executeCommand('setContext', 'stlinkAutodebug.active', true);

  function allProjects() {
    return (vscode.workspace.workspaceFolders ?? [])
      .flatMap(f => findIocFiles(f.uri.fsPath).map(ioc => readProject(ioc, f.uri.fsPath)));
  }

  function projectFor(ioc) {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(ioc));
    return folder ? readProject(ioc, folder.uri.fsPath) : undefined;
  }

  // ------------------------------------------------------------ file setup

  // Offers to add what a project is missing; writes nothing unless accepted
  // (or generateFiles is "auto"). `explicit` is the Set Up command.
  async function setUp(projects, explicit) {
    const s = settings();
    if (!explicit && s.generateFiles === 'off') return;
    const declined = context.workspaceState.get('declined', []);
    for (const project of projects) {
      if (!explicit && declined.includes(project.ioc)) continue;
      const pending = await apply(project, s, false);
      if (!pending.length) {
        if (explicit) vscode.window.showInformationMessage(`${project.name} is already set up for ST-Link.`);
        continue;
      }
      if (explicit || s.generateFiles === 'ask') {
        const { text, onlyUpdates } = describeChanges(pending);
        const ok = onlyUpdates ? 'Update' : 'Set up';
        const choice = await vscode.window.showInformationMessage(
          onlyUpdates
            ? `ST-Link Auto Debug generates ${project.name}'s build/flash/debug entries differently now. ` +
              `Update the ones it wrote earlier (you haven't edited them): ${text.replace(/^update /, '')}?`
            : `${project.name} is an STM32 project without the ST-Link build/flash/debug setup. ${text[0].toUpperCase()}${text.slice(1)}?`,
          ok, ...(explicit ? [] : ["Don't ask for this project"]));
        if (choice === "Don't ask for this project") {
          await context.workspaceState.update('declined', [...declined, project.ioc]);
          log.appendLine(`${project.name}: setup declined; run "ST-Link: Set Up Project for Board Debugging" to add it later`);
        }
        if (choice !== ok) continue;
      }
      if (explicit) {
        await context.workspaceState.update('declined', declined.filter(f => f !== project.ioc));
      }
      const written = await apply(project, s, true);
      if (written.length) {
        const { text, onlyUpdates } = describeChanges(written);
        log.appendLine(`${project.name}: ${text}`);
        vscode.window.showInformationMessage(
          (onlyUpdates ? `${project.name}: updated ${text.replace(/^update /, '')}.` : `${project.name} is set up for ST-Link: ${text.replace(/\bupdate\b/, 'updated').replace(/^add/, 'added')}.`) +
          (project.build === 'none' ? ' No build system yet: build it once in STM32CubeIDE or generate it with the CMake toolchain.' : ''));
      }
      checkTools(project, s);
    }
  }

  // Works out (and with write=true, makes) the changes; returns what changes.
  async function apply(project, s, write) {
    const changes = [];
    const folderUri = vscode.Uri.file(project.folder);
    const target = targetCfg(project.family);
    const cfgFile = path.join(project.dir, 'openocd.cfg');
    if (!fs.existsSync(cfgFile)) {
      if (!target) {
        log.appendLine(`${project.name}: OpenOCD has no target configuration for ${project.family}`);
      } else {
        if (write) fs.writeFileSync(cfgFile, openocdCfg(project, target));
        changes.push({ file: path.join(project.rel, 'openocd.cfg'), newFile: true, added: ['openocd.cfg'], updated: [] });
      }
    }
    const cppFile = path.join(project.folder, '.vscode', 'c_cpp_properties.json');
    if (!fs.existsSync(cppFile)) {
      if (write) {
        fs.mkdirSync(path.dirname(cppFile), { recursive: true });
        fs.writeFileSync(cppFile, cppProperties(project));
      }
      changes.push({ file: '.vscode/c_cpp_properties.json', newFile: true, added: ['c_cpp_properties.json'], updated: [] });
    }
    const dbFile = path.join(project.dir, 'compile_commands.json');
    if ((project.build === 'make' || project.build === 'standalone') && !fs.existsSync(dbFile)) {
      if (write) {
        fs.writeFileSync(dbFile, compileCommands(project));
        offerLinting();
      }
      changes.push({ file: path.join(project.rel, 'compile_commands.json'), newFile: true, added: ['compile_commands.json'], updated: [] });
    }
    const { tasks, configurations } = entries(project, s);
    const written = { ...context.workspaceState.get('written', {}) };
    for (const [section, key, version, desired, file] of [
      ['tasks', 'tasks', '2.0.0', tasks, '.vscode/tasks.json'],
      ['launch', 'configurations', '0.2.0', configurations, '.vscode/launch.json'],
    ]) {
      const cfg = vscode.workspace.getConfiguration(section, folderUri);
      const info = cfg.inspect(key);
      const current = info?.workspaceFolderValue ?? info?.workspaceValue ?? [];
      const merge = mergeEntries(current, desired, section === 'tasks' ? 'label' : 'name', written, `${project.folder}:${section}`);
      if (!merge.changed) continue;
      changes.push({ file, newFile: !Array.isArray(current) || !current.length, added: merge.added, updated: merge.updated });
      if (!write) continue;
      const v = cfg.inspect('version');
      if (!(v?.workspaceFolderValue ?? v?.workspaceValue)) {
        await cfg.update('version', version, vscode.ConfigurationTarget.WorkspaceFolder);
      }
      await cfg.update(key, merge.out, vscode.ConfigurationTarget.WorkspaceFolder);
    }
    if (write) await context.workspaceState.update('written', written);
    return changes;
  }

  // The STM32Cube clangd extension drops every diagnostic clangd sends unless
  // its enableLinting is on (off by default): errors only showed on building.
  async function offerLinting() {
    if (!vscode.extensions.getExtension('stmicroelectronics.stm32cube-ide-clangd')) return;
    const c = vscode.workspace.getConfiguration('stm32cube-ide-clangd');
    if (c.get('enableLinting') || context.globalState.get('lintingDeclined')) return;
    const choice = await vscode.window.showInformationMessage(
      'The STM32Cube clangd extension hides errors and warnings while you type (stm32cube-ide-clangd.enableLinting is off). Turn them on?',
      'Turn On', "Don't Ask Again");
    if (choice === 'Turn On') await c.update('enableLinting', true, vscode.ConfigurationTarget.Global);
    if (choice === "Don't Ask Again") await context.globalState.update('lintingDeclined', true);
  }

  // Repairs what a project built somewhere else (on Windows, or before it was
  // moved or copied) keeps of that place: Debug/makefile's absolute paths, its
  // objects, and the compile_commands.json written for it.
  function fixMakefile(dir) {
    if (path.basename(dir) === 'Debug' || !fs.existsSync(path.join(dir, 'Debug', 'makefile'))) return;
    const name = path.basename(dir);
    try {
      const ioc = findIocFiles(dir, 0)[0];
      const project = ioc && projectFor(ioc);
      if (project && refreshCompileCommands(project)) log.appendLine(`${name}: rewrote compile_commands.json`);
    } catch (e) {
      log.appendLine(`${name}: could not update compile_commands.json: ${e.message}`);
    }
    // On Windows a C:\\ path is this machine's own and every object has one.
    if (WINDOWS) return;
    let fixes, removed;
    try {
      fixes = fixMakefilePaths(dir);
      removed = removeForeignObjects(dir);
    } catch (e) {
      return void log.appendLine(`${dir}: could not fix the build made elsewhere: ${e.message}`);
    }
    for (const f of fixes) log.appendLine(`${name}: Debug/makefile: ${f}`);
    if (removed) log.appendLine(`${name}: removed ${removed} objects compiled elsewhere`);
    const done = [
      fixes.length ? `replaced ${fixes.length} absolute path${fixes.length > 1 ? 's' : ''} in Debug/makefile with relative ones` : '',
      removed ? `removed ${removed} object${removed > 1 ? 's' : ''} compiled there, so the next build compiles them here (and the debugger finds the sources)` : '',
    ].filter(Boolean);
    if (done.length) {
      vscode.window.showInformationMessage(`${name} was built by STM32CubeIDE in another folder or on another computer: ${done.join('; ')}.`);
    }
  }

  function checkTools(project, s) {
    const need = [s.openocdPath, s.gdbPath];
    if (project.build === 'make' || project.build === 'standalone') need.push(s.makeCommand);
    if (project.build === 'cmake') need.push(s.cubeCommand);
    const absent = need.filter(c => !which(c));
    if (absent.length) vscode.window.showWarningMessage(`ST-Link setup for ${project.name}: not found on PATH: ${absent.join(', ')}.`);
  }

  // ------------------------------------------------------------ USB events

  function syncWatching() {
    stopWatching();
    if (!config().get('watchUsb')) return;
    // Device nodes appear in /dev/bus/usb/NNN on plug and vanish on unplug. On
    // Apple Silicon a port's host controller (and so /dev/bus/usb itself) only
    // exists while something is plugged in, so also watch the parents for the
    // tree appearing; every event re-syncs the watched set.
    const dirs = ['/dev', '/dev/bus', USB_DEV];
    try { for (const d of fs.readdirSync(USB_DEV)) dirs.push(path.join(USB_DEV, d)); } catch { /* no USB host yet */ }
    for (const d of dirs) {
      if (!fs.existsSync(d)) continue;
      try {
        const w = fs.watch(d, () => schedule(1000));
        w.on('error', () => schedule(1000)); // the directory went away with its controller
        watchers.push(w);
      } catch (e) {
        log.appendLine(`cannot watch ${d}: ${e.message}`);
      }
    }
  }

  function stopWatching() {
    for (const w of watchers) w.close();
    watchers = [];
  }

  // Hotplug events come in bursts, and udev grants device access shortly after
  // the node appears; wait for both to settle.
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(() => { syncWatching(); check(); }, ms);
  }

  function check() {
    const probe = findStlink(ids);
    const key = probe && (probe.node ?? probe.id);
    if (key === current) return;
    current = key;
    if (!probe) {
      status.hide();
      log.appendLine('ST-Link disconnected');
      return;
    }
    log.appendLine(`ST-Link connected: ${probe.product} (${probe.id}) ${probe.node ?? ''}`);
    status.text = `$(debug-alt) ${probe.product}`;
    status.show();
    onConnect(probe).catch(e => log.appendLine(`error: ${e.message}`));
  }

  async function onConnect(probe) {
    if (!canOpen(probe.node)) {
      // udev may not have applied the access rule yet.
      await new Promise(r => setTimeout(r, 1500));
      if (!canOpen(probe.node)) return permissionWarning(probe);
    }
    const mode = config().get('onConnect');
    if (mode === 'nothing' || vscode.debug.activeDebugSession) return;
    const project = await pickProject(true);
    if (!project) return;
    if (mode !== 'ask') return run(mode, project);
    const target = project.board ?? project.mcu ?? 'board';
    let msg = `${probe.product} connected. Flash ${project.name} to the ${target}?`;
    if (project.build === 'none' && !fs.existsSync(path.join(project.dir, elfRel(project)))) {
      msg += ' No ELF found yet: build the project first.';
    } else if (project.build === 'none' && elfIsStale(project)) {
      msg += ' Its ELF is older than the sources: build first to flash your latest code.';
    }
    const choice = await vscode.window.showInformationMessage(msg, 'Flash & Debug', 'Flash only');
    if (choice === 'Flash & Debug') await run('debug', project);
    else if (choice === 'Flash only') await run('flash', project);
  }

  function permissionWarning(probe) {
    vscode.window.showWarningMessage(
      `${probe.product} found, but ${probe.node} is not accessible to your user. ` +
      'Unplug and replug it so the udev rules apply.');
  }

  async function pickProject(quiet) {
    const projects = allProjects();
    if (projects.length === 0) {
      if (!quiet) vscode.window.showWarningMessage('No STM32CubeMX project (.ioc) in this workspace.');
      return undefined;
    }
    if (projects.length === 1) return projects[0];
    const pick = await vscode.window.showQuickPick(
      projects.map(p => ({ label: p.name, description: p.board ?? p.mcu, detail: p.dir, project: p })),
      { placeHolder: 'Which STM32 project?' });
    return pick?.project;
  }

  // ------------------------------------------------------------ actions

  async function run(action, project) {
    project ??= await pickProject(false);
    if (!project) return;
    const probe = findStlink(ids);
    if (!probe) return void vscode.window.showErrorMessage('No ST-Link connected.');
    if (!canOpen(probe.node)) return permissionWarning(probe);
    const s = settings();
    const pending = await apply(project, s, false);
    if (pending.length) {
      if (s.generateFiles !== 'auto') {
        const ok = await vscode.window.showInformationMessage(
          `To flash and debug ${project.name}, ST-Link Auto Debug needs to ${describeChanges(pending).text}. OK?`, 'Set up');
        if (ok !== 'Set up') return;
      }
      await apply(project, s, true);
      checkTools(project, s);
    }
    if (!fs.existsSync(path.join(project.dir, 'openocd.cfg'))) {
      return void vscode.window.showErrorMessage(`No openocd.cfg for ${project.name}: OpenOCD has no target configuration for ${project.family ?? 'this MCU'}.`);
    }
    if (project.build === 'none' && !fs.existsSync(path.join(project.dir, elfRel(project)))) {
      return void vscode.window.showErrorMessage(`No ELF found for ${project.name}. Build the project first.`);
    }
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.dir));
    const l = labels(project);
    const { tasks, launch } = entries(project, s);
    log.appendLine(`${action}: ${project.name} (${project.dir})`);

    if (action === 'flash') {
      // Prefer the workspace task, so its Build dependency and any edits apply.
      const scope = folder?.uri.toString();
      const task = (await vscode.tasks.fetchTasks()).find(t => t.name === l.flash && t.scope?.uri?.toString() === scope)
        ?? inlineTask(tasks.find(t => t.label === l.flash), folder, project);
      // A failed Build dependency never starts the Flash process; drop any
      // listener left from such a run before adding this one.
      flashDone?.dispose();
      flashDone = vscode.tasks.onDidEndTaskProcess(e => {
        if (e.execution.task.name !== l.flash) return;
        flashDone.dispose();
        if (e.exitCode === 0) vscode.window.showInformationMessage(`Flashed ${project.name}; the board is running it.`);
        else vscode.window.showErrorMessage(`Flashing ${project.name} failed (exit code ${e.exitCode}). See the terminal.`);
      });
      return vscode.tasks.executeTask(task);
    }

    if (!vscode.extensions.getExtension('ms-vscode.cpptools')) {
      return void vscode.window.showErrorMessage('Debugging needs the C/C++ extension (ms-vscode.cpptools).');
    }
    const named = (vscode.workspace.getConfiguration('launch', folder?.uri).get('configurations') ?? [])
      .some(c => c && c.name === l.debug);
    await vscode.debug.startDebugging(folder, named ? l.debug : launch);
  }

  // ------------------------------------------------------------ simulator

  // A `main` function breakpoint in the Breakpoints view, so a session stops
  // at the start. Unlike a tbreak in the launch commands, the debug adapter
  // knows it (it is reported as a breakpoint, not an exception) and the user
  // sees it and can untick or remove it. One that exists, even unticked, is
  // left alone.
  function stopAtMain(s) {
    if (!s.stopAtMain) return;
    if (vscode.debug.breakpoints.some(b => b instanceof vscode.FunctionBreakpoint && b.functionName === 'main')) return;
    vscode.debug.addBreakpoints([new vscode.FunctionBreakpoint('main')]);
    log.appendLine('added a function breakpoint on main (Breakpoints view; stlinkAutodebug.stopAtMain)');
  }

  // While paused, program time stands still (the SysTick that drives the HAL
  // tick stops with the core, on the board as in the simulator), and a step
  // runs only microseconds of it. So anything timed - a debounce, a delay -
  // never happens when stepping. This adds `advanceTimeMs` to the HAL's
  // millisecond counter, as if that much time had passed.
  async function advanceTime() {
    const session = vscode.debug.activeDebugSession;
    if (session?.type !== 'cppdbg') return void vscode.window.showErrorMessage('Advance program time needs a paused C/C++ debug session.');
    const ms = Math.round(settings().advanceTimeMs);
    const frameId = vscode.debug.activeStackItem?.frameId;
    try {
      await session.customRequest('evaluate', { expression: `-exec set var uwTick = uwTick + ${ms}`, context: 'repl', frameId });
      const now = await session.customRequest('evaluate', { expression: 'uwTick', context: 'watch', frameId });
      vscode.window.setStatusBarMessage(`$(watch) Program time +${ms} ms (HAL tick now ${now.result} ms)`, 5000);
      log.appendLine(`advanced uwTick by ${ms} ms to ${now.result}`);
    } catch (e) {
      vscode.window.showErrorMessage(`Could not advance program time: ${e.message}. It needs the program paused and built with the STM32 HAL (uwTick).`);
    }
  }

  // F10/F11/Shift+F11 in our debug sessions. VS Code reports no key release,
  // but a held key repeats (about 25 times a second after a short delay), so:
  // a press steps as usual, and while the repeats keep coming, it steps at
  // most `heldStepRate` times a second, dropping repeats that arrive while the
  // last step is still running. Releasing the key ends the repeats, and so
  // the stepping.
  async function heldStep(kind) {
    const session = vscode.debug.activeDebugSession;
    if (!session || running.has(session.id)) return;
    const now = Date.now();
    if (now - lastStep < 1000 / Math.max(1, settings().heldStepRate)) return;
    lastStep = now;
    // Resolves once the adapter acknowledged the step, by which time the
    // tracker has marked the session running until its 'stopped' event.
    try {
      await vscode.commands.executeCommand(`workbench.action.debug.${kind}`);
    } catch (e) {
      log.appendLine(`${kind}: ${e.message}`);
    }
  }

  async function setSimulatorDebug(on) {
    await config().update('simulator.debug', on, vscode.ConfigurationTarget.Global);
    vscode.window.setStatusBarMessage(`ACII simulator: ${on ? 'debug (stops at your breakpoints)' : 'just run'}`, 3000);
  }

  function showSimStatus() {
    const debug = settings().simulatorDebug;
    simStatus.text = `$(${debug ? 'debug-alt' : 'play'}) ACII`;
    simStatus.tooltip = `Build and ${debug ? 'debug' : 'run'} in the ACII simulator`;
    simDebugStatus.text = `$(${debug ? 'pass-filled' : 'circle-large-outline'}) Debug`;
    simDebugStatus.tooltip = `Debug in the ACII simulator: ${debug ? 'on (stops at your breakpoints)' : 'off (just runs)'}. Click to toggle.`;
    simStatus.show();
    simDebugStatus.show();
  }

  // Builds the project, then runs it in the ACII simulator, or debugs it there
  // (`debug` defaults to the stlinkAutodebug.simulator.debug checkbox). The
  // simulator panel opens if it is not open yet and is reused afterwards.
  async function simulate(project, debug) {
    if (simBusy) return void vscode.window.showInformationMessage('The ACII simulator is already starting.');
    project ??= await pickProject(false);
    if (!project) return;
    const s = settings();
    debug ??= s.simulatorDebug;
    const script = findSimulator(s.simulatorPath);
    if (!script) {
      const choice = await vscode.window.showErrorMessage(
        'ACII simulator not found. Set stlinkAutodebug.simulator.path to its simulador-acii.sh (in the Panel_py folder).',
        'Open Settings');
      if (choice) vscode.commands.executeCommand('workbench.action.openSettings', 'stlinkAutodebug.simulator.path');
      return;
    }
    if (debug && !vscode.extensions.getExtension('ms-vscode.cpptools')) {
      return void vscode.window.showErrorMessage('Debugging needs the C/C++ extension (ms-vscode.cpptools).');
    }
    simBusy = true;
    try {
      // A debug session still attached to the old simulator would lose its
      // target when the simulator restarts.
      for (const session of [vscode.debug.activeDebugSession].filter(Boolean)) {
        if (/ \(ACII Simulator\)$/.test(session.name)) await vscode.debug.stopDebugging(session);
      }
      fixMakefile(project.dir);
      if (project.build !== 'none' && !(await build(project, s))) return;
      const elf = path.join(project.dir, elfRel(project));
      if (!fs.existsSync(elf)) {
        return void vscode.window.showErrorMessage(`No ELF found for ${project.name} (${elf}). Build the project first.`);
      }
      if (project.build === 'none' && elfIsStale(project)) {
        vscode.window.showWarningMessage(`${project.name}'s ELF is older than its sources and it has no build system here: running the old build.`);
      }
      log.appendLine(`simulator ${debug ? 'debug' : 'run'}: ${elf}`);
      const started = startSimulator(script);
      const ready = waitForSim(debug ? 'gdb' : 'conectado');
      sim.proc.stdin.write(JSON.stringify({ orden: 'arranca', elf, esperar: debug }) + '\n');
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: `${started ? 'Opening' : 'Restarting'} the ACII simulator with ${project.name}…`,
      }, () => ready);
      if (!debug) return;
      // The simulator is up: a run may restart it from here on, even while
      // VS Code is still starting the debug session.
      simBusy = false;
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.dir));
      simAttaching = true;
      try {
        await vscode.debug.startDebugging(folder, simulatorLaunch(project, elf, s));
      } finally {
        simAttaching = false;
      }
    } catch (e) {
      vscode.window.showErrorMessage(`ACII simulator: ${e.message}`, 'Show log').then(c => { if (c) log.show(); });
    } finally {
      simBusy = false;
    }
  }

  // Runs the project's Build task; resolves to whether it succeeded.
  async function build(project, s) {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.dir));
    const name = project.buildTask ?? labels(project).build;
    const scope = folder?.uri.toString();
    // A tasks.json task in a single-folder workspace may have no scope.uri.
    const sameScope = t => !t.scope?.uri || t.scope.uri.toString() === scope;
    const entry = entries(project, s).tasks.find(t => t.label === name);
    const task = (await vscode.tasks.fetchTasks()).find(t => t.name === name && sameScope(t))
      ?? (entry && inlineTask(entry, folder, project));
    if (!task) {
      vscode.window.showErrorMessage(`Build task “${name}” for ${project.name} was not found in .vscode/tasks.json.`);
      return false;
    }
    let execution;
    const ended = new Promise(resolve => {
      const done = vscode.tasks.onDidEndTaskProcess(e => {
        if (e.execution !== execution && e.execution.task.name !== task.name) return;
        done.dispose();
        resolve(e.exitCode);
      });
    });
    execution = await vscode.tasks.executeTask(task);
    const code = await ended;
    if (code !== 0) vscode.window.showErrorMessage(`Building ${project.name} failed (exit code ${code}). See the terminal.`);
    return code === 0;
  }

  // Starts the simulator panel unless ours is still open; true if started.
  // It is driven over stdin (--ordenes) and reports "@event detail" lines.
  function startSimulator(script) {
    if (sim && sim.proc.exitCode === null && !sim.proc.killed) return false;
    // Windows: panel.py through the py launcher (python.org's installer adds it;
    // a bare `python` may be the Microsoft Store stub).
    const python = WINDOWS ? (which('py') ? ['py', '-3'] : ['python']) : ['python3'];
    const [cmd, args] = script.endsWith('.py') ? [python[0], [...python.slice(1), script]] : [script, []];
    const proc = spawn(cmd, [...args, '--ordenes'], { cwd: path.dirname(script), stdio: ['pipe', 'pipe', 'pipe'] });
    const current = { proc, listeners: new Set() };
    sim = current;
    log.appendLine(`simulator: started ${script} (pid ${proc.pid})`);
    let buffered = '';
    proc.stdout.on('data', chunk => {
      const lines = (buffered + chunk).split(/\r?\n/); // \r\n from Python on Windows
      buffered = lines.pop();
      for (const line of lines.filter(Boolean)) {
        log.appendLine(`simulator: ${line}`);
        const m = /^@(\S+)\s*(.*)$/.exec(line);
        if (m?.[1] === 'monitor') current.monitor = Number(m[2]); // Renode's monitor port
        if (m) for (const l of current.listeners) l(m[1], m[2]);
      }
    });
    proc.stderr.on('data', chunk => log.append(`simulator: ${chunk}`));
    proc.stdin.on('error', () => { /* the panel was closed */ });
    const gone = (why) => {
      log.appendLine(`simulator: panel ${why}`);
      for (const l of current.listeners) l('cerrado', why);
      if (sim === current) sim = undefined;
      // The simulator is the debug target: with it gone, the session has
      // nothing to talk to, so end it instead of leaving it hanging.
      for (const session of [...simSessions]) vscode.debug.stopDebugging(session);
    };
    proc.on('error', e => gone(`could not start: ${e.message}`));
    proc.on('exit', code => gone(`closed (exit code ${code})`));
    return true;
  }

  // Resolves when the simulator reports `event`; rejects on a failure.
  function waitForSim(event) {
    const current = sim;
    return new Promise((resolve, reject) => {
      const finish = (fn, v) => { clearTimeout(t); current.listeners.delete(listener); fn(v); };
      const t = setTimeout(() => finish(reject, new Error('the simulator did not start in time')), SIM_START_TIMEOUT);
      const listener = (name, detail) => {
        if (name === event) finish(resolve);
        else if (name === 'fallo') finish(reject, new Error(detail || 'the simulator could not start'));
        else if (name === 'cerrado') finish(reject, new Error(`the simulator panel ${detail || 'was closed'}`));
      };
      current.listeners.add(listener);
    });
  }

  function closeSimulator() {
    if (!sim) return;
    try { sim.proc.stdin.write(JSON.stringify({ orden: 'cierra' }) + '\n'); } catch { /* already gone */ }
  }

  // VS Code closing or the extension reloading: ask the panel to close (it
  // stops Renode too) and wait for it. Killing the panel instead would leave
  // Renode running, since it lives in its own session.
  stopSimulatorOnExit = () => {
    const current = sim;
    if (!current || current.proc.exitCode !== null) return Promise.resolve();
    return new Promise(resolve => {
      const t = setTimeout(resolve, 8000);
      current.proc.once('exit', () => { clearTimeout(t); resolve(); });
      closeSimulator();
    });
  };

  // A task from a generated entry, for when tasks.json generation is off.
  function inlineTask(entry, folder, project) {
    const resolve = v => v.split('${workspaceFolder}').join(project.folder);
    return new vscode.Task({ type: 'process' }, folder ?? vscode.TaskScope.Workspace, entry.label, 'ST-Link',
      new vscode.ProcessExecution(entry.command, entry.args.map(resolve), {
        cwd: resolve(entry.options.cwd),
        ...(entry.options.env ? { env: { PATH: entry.options.env.PATH.split('${env:PATH}').join(process.env.PATH ?? '') } } : {}),
      }), []);
  }

  // OpenOCD is silent in pipe mode; surface its errors when a session fails.
  function reportOpenocd(session) {
    const started = sessions.get(session.id);
    sessions.delete(session.id);
    if (!started || !session.workspaceFolder) return;
    const file = path.join(session.workspaceFolder.uri.fsPath, OPENOCD_LOG);
    let text;
    try {
      if (fs.statSync(file).mtimeMs < started - 1000) return;
      text = fs.readFileSync(file, 'utf8');
    } catch { return; }
    const errors = text.split('\n').filter(l => l.startsWith('Error:'));
    if (!errors.length) return;
    let hint = '';
    if (errors.some(e => /open failed|unable to open|LIBUSB_ERROR/i.test(e))) {
      hint = ' Is the ST-Link connected and not used by another program?';
    } else if (errors.some(e => /target voltage|init mode failed|unable to connect/i.test(e))) {
      hint = ' Check that the board is powered and the SWD wiring/jumpers are in place.';
    }
    vscode.window.showErrorMessage(`OpenOCD: ${errors[0].replace(/^Error:\s*/, '')}.${hint}`, 'Open log').then(c => {
      if (c) vscode.window.showTextDocument(vscode.Uri.file(file));
    });
  }
}

function deactivate() { return stopSimulatorOnExit?.(); }

module.exports = {
  activate,
  deactivate,
  _test: { stlinkIds, findStlink, findIocFiles, readProject, userBuildTask, readJsonc, targetCfg, elfRel, elfIsStale, entries, projectForDebugConfiguration, openocdCfg, mergeEntries, describeChanges, fixMakefilePaths, removeForeignObjects, refreshCompileCommands, findSimulator, simulatorLaunch, which, cubeIdeBin, resolveTools, newlibInclude, cpuFlags, compileCommands, renodeMonitorPort, renodeMonitor, uwTickAddress },
};
