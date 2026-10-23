// Git uses C-style quoted paths, with non-ASCII UTF-8 bytes written as octal.
function decodePath(value) {
  if (!value.startsWith('"')) return value;
  const bytes = [], encoder = new TextEncoder();
  const escapes = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  for (let index = 1; index < value.length; index++) {
    const character = value[index];
    if (character === '"') break;
    if (character !== '\\') {
      const point = value.codePointAt(index);
      bytes.push(...encoder.encode(String.fromCodePoint(point)));
      if (point > 0xffff) index++;
      continue;
    }
    const escaped = value[++index];
    if (escaped === undefined) { bytes.push(92); break; }
    if (/[0-7]/.test(escaped)) {
      let octal = escaped;
      while (octal.length < 3 && /[0-7]/.test(value[index + 1] || '')) octal += value[++index];
      bytes.push(parseInt(octal, 8));
    } else {
      bytes.push(...encoder.encode(escapes[escaped] ?? `\\${escaped}`));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function quotedEnd(value) {
  for (let index = 1; index < value.length; index++) {
    if (value[index] === '\\') index++;
    else if (value[index] === '"') return index + 1;
  }
  return value.length;
}

function filePath(value, removePrefix = false) {
  const raw = value.startsWith('"') ? value.slice(0, quotedEnd(value)) : value.split('\t', 1)[0];
  const decoded = decodePath(raw);
  if (decoded === '/dev/null') return null;
  return removePrefix ? decoded.replace(/^[ab]\//, '') : decoded;
}

function headerPaths(value) {
  if (value.startsWith('"')) {
    const end = quotedEnd(value);
    return [filePath(value.slice(0, end), true), filePath(value.slice(end).trimStart(), true)];
  }
  const quotedSecond = value.indexOf(' "');
  if (quotedSecond >= 0) return [filePath(value.slice(0, quotedSecond), true), filePath(value.slice(quotedSecond + 1), true)];

  // Unquoted paths may contain spaces. An unchanged pair identifies the split
  // unambiguously; rename/copy and ---/+++ headers refine the fallback later.
  let boundary = value.indexOf(' b/');
  const fallback = boundary;
  while (boundary >= 0) {
    const before = value.slice(0, boundary), after = value.slice(boundary + 1);
    if (before.slice(2) === after.slice(2)) return [filePath(before, true), filePath(after, true)];
    boundary = value.indexOf(' b/', boundary + 1);
  }
  if (fallback >= 0) return [filePath(value.slice(0, fallback), true), filePath(value.slice(fallback + 1), true)];
  return ['', ''];
}

/** Parse a unified Git diff without interpreting or escaping its contents. */
export function parseGitDiff(source) {
  const files = [];
  let current = null;
  let hunk = null;
  let oldLine = 0, newLine = 0, oldRemaining = 0, newRemaining = 0;

  function start(oldPath = '', newPath = '') {
    current = {
      file: { path: newPath ?? oldPath ?? '', oldPath, status: 'M', additions: 0, deletions: 0, binary: false, metadata: [], hunks: [] },
      oldPath, newPath, oldMode: '', newMode: '', explicitStatus: '', seenOldHeader: false
    };
    files.push(current.file);
    hunk = null;
  }

  function update() {
    const { file, oldPath, newPath, oldMode, newMode, explicitStatus } = current;
    file.path = newPath ?? oldPath ?? '';
    file.oldPath = oldPath;
    file.status = explicitStatus || (oldPath === null ? 'A' : newPath === null ? 'D' :
      oldMode && newMode && oldMode.slice(0, 3) !== newMode.slice(0, 3) ? 'T' :
      oldPath && newPath && oldPath !== newPath ? 'R' : 'M');
  }

  const lines = String(source ?? '').split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (index === lines.length - 1 && line === '') continue;

    if (line.startsWith('diff --git ')) {
      const [before, after] = headerPaths(line.slice(11));
      start(before, after);
      current.file.metadata.push(line);
      continue;
    }

    if (hunk) {
      if (line.startsWith('\\ ')) {
        hunk.lines.push({ type: 'note', oldLine: null, newLine: null, text: line });
        continue;
      }
      const prefix = line[0];
      if (prefix === ' ' && oldRemaining > 0 && newRemaining > 0) {
        hunk.lines.push({ type: 'context', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
        oldRemaining--; newRemaining--;
        continue;
      }
      if (prefix === '+' && newRemaining > 0) {
        hunk.lines.push({ type: 'added', oldLine: null, newLine: newLine++, text: line.slice(1) });
        newRemaining--; current.file.additions++;
        continue;
      }
      if (prefix === '-' && oldRemaining > 0) {
        hunk.lines.push({ type: 'removed', oldLine: oldLine++, newLine: null, text: line.slice(1) });
        oldRemaining--; current.file.deletions++;
        continue;
      }
    }

    // File markers are inspected after hunk lines so code beginning with --
    // or ++ is not mistaken for another file's ---/+++ header.
    if (line.startsWith('--- ')) {
      if (!current || current.seenOldHeader) start();
      current.oldPath = filePath(line.slice(4), true);
      current.seenOldHeader = true;
      hunk = null;
    } else if (line.startsWith('+++ ')) {
      if (!current) start();
      current.newPath = filePath(line.slice(4), true);
      hunk = null;
    } else if (!current) {
      continue;
    }

    const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/);
    if (match) {
      oldLine = Number(match[1]); newLine = Number(match[3]);
      oldRemaining = match[2] === undefined ? 1 : Number(match[2]);
      newRemaining = match[4] === undefined ? 1 : Number(match[4]);
      hunk = { header: line, oldStart: oldLine, newStart: newLine, lines: [] };
      current.file.hunks.push(hunk);
      update();
      continue;
    }

    if (line.startsWith('rename from ')) { current.oldPath = filePath(line.slice(12)); current.explicitStatus = 'R'; }
    else if (line.startsWith('rename to ')) { current.newPath = filePath(line.slice(10)); current.explicitStatus = 'R'; }
    else if (line.startsWith('copy from ')) { current.oldPath = filePath(line.slice(10)); current.explicitStatus = 'C'; }
    else if (line.startsWith('copy to ')) { current.newPath = filePath(line.slice(8)); current.explicitStatus = 'C'; }
    else if (line.startsWith('new file mode ')) { current.oldPath = null; current.explicitStatus = 'A'; }
    else if (line.startsWith('deleted file mode ')) { current.newPath = null; current.explicitStatus = 'D'; }
    else if (line.startsWith('old mode ')) current.oldMode = line.slice(9);
    else if (line.startsWith('new mode ')) current.newMode = line.slice(9);

    if (line === 'GIT binary patch' || /^Binary files .+ differ$/.test(line)) current.file.binary = true;
    current.file.metadata.push(line);
    update();
  }
  return files;
}
