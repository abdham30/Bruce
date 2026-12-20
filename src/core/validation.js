export const validationTypes = [
  'manual', 'required-text', 'forbidden-text', 'pattern', 'required-headings',
  'forbidden-imports', 'forbidden-dependencies', 'structure', 'custom',
];

// A single bounded repetition and no branching, backreferences or group nesting.
export function compilePattern(source) {
  if (typeof source !== 'string' || !source.length || source.length > 120) {
    throw new Error('Enter a pattern of 1 to 120 characters.');
  }
  const atom = String.raw`(?:\\[dDsSwWnrt.^$+*?{}()|\[\]\\-]|\[(?:\\[dDsSwWnrt\[\]\\-]|[^\[\]\\\r\n])+\]|[^\\()[\]|*+?{}^$\r\n])`;
  const syntax = new RegExp(String.raw`^\^?(?:${atom}(?:\{\d{1,2}(?:,\d{1,2})?\})?)+\$?$`);
  const quantifiers = [...source.matchAll(/\\.|\[(?:\\.|[^\]\\])*\]|\{(\d{1,2})(?:,(\d{1,2}))?\}/g)]
    .filter(match => match[1]);
  if (!syntax.test(source) || quantifiers.length > 1 || quantifiers.some(match => Number(match[2] ?? match[1]) > 32)) {
    throw new Error('Use literals, character classes, anchors and at most one bounded repeat up to 32. Groups and alternation are unavailable.');
  }
  try {
    return new RegExp(source, 'imu');
  } catch {
    throw new Error('The regular expression is invalid.');
  }
}

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sections = ['dependencies', 'optionalDependencies', 'peerDependencies'];

export function codeBlocks(text) {
  const blocks = [];
  let offset = 0;
  let open;
  for (const line of text.split('\n')) {
    const match = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/.exec(line);
    if (match) {
      const [, fence, info] = match;
      if (!open) {
        open = { fence, language: info.trim(), offset: offset + line.length + 1, start: offset };
      } else if (fence[0] === open.fence[0] && fence.length >= open.fence.length && !info.trim()) {
        blocks.push({ ...open, text: text.slice(open.offset, offset), end: offset + line.length });
        open = undefined;
      }
    }
    offset += line.length + 1;
  }
  return blocks;
}

function packageDependency(text, names, blocks) {
  const parsed = [];
  const candidates = [...blocks.filter(block => /^(?:jsonc?|package\.json)?$/i.test(block.language))];
  if (text.trim().startsWith('{')) candidates.push({ text: text.trim(), offset: text.indexOf('{') });
  for (const candidate of candidates) {
    try {
      const manifest = JSON.parse(candidate.text);
      if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) parsed.push({ candidate, manifest });
    } catch { /* Prose and incomplete JSON provide no manifest coverage. */ }
  }
  for (const { candidate, manifest } of parsed) {
    for (const section of [...sections, ...(names.includes('*') ? [] : ['devDependencies'])]) {
      const packages = manifest[section];
      if (!packages || typeof packages !== 'object' || Array.isArray(packages)) continue;
      const dependency = Object.keys(packages).find(name => names.includes('*') || names.includes(name.toLowerCase()));
      if (dependency) {
        const offset = candidate.text.indexOf(JSON.stringify(dependency));
        return { index: candidate.offset + offset, reason: `Found ${dependency} in ${section}.` };
      }
    }
  }
  return parsed.some(({ manifest }) => [...sections, 'devDependencies', 'name'].some(key => Object.hasOwn(manifest, key)))
    ? null : undefined;
}

function forbiddenImport(text, values) {
  const pattern = /\b(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+|use\s+)['"]([^'"\r\n]+)['"]|^\s*(?:from|import)\s+([\w.]+)(?=\s|,|$)/gm;
  for (const match of text.matchAll(pattern)) {
    const name = (match[1] ?? match[2]).toLowerCase();
    if (values.some(value => name === value || name.startsWith(value + '/') || name.startsWith(value + '.'))) {
      return { index: match.index, reason: `Found an import of ${name}.` };
    }
  }
  return null;
}

function check(text, rule, blocks) {
  const { validationType: type, validationConfig: config } = rule;
  const values = config.values ?? [];
  const lower = text.toLowerCase();
  switch (type) {
    case 'required-text': {
      const missing = values.find(value => !lower.includes(value.toLowerCase()));
      return missing ? { reason: `Missing required text “${missing}”.` } : null;
    }
    case 'forbidden-text': {
      const match = values.find(value => lower.includes(value.toLowerCase()));
      return match ? { index: lower.indexOf(match.toLowerCase()), reason: `Found forbidden text “${match}”.` } : null;
    }
    case 'required-headings': {
      const missing = values.find(value => {
        const matches = text.matchAll(new RegExp(`^ {0,3}#{1,6}[ \t]+${escape(value)}[ \t]*(?:#+[ \t]*)?$`, 'gim'));
        return ![...matches].some(match => !blocks.some(block => match.index >= block.start && match.index < block.end));
      });
      return missing ? { reason: `Missing Markdown heading “${missing}”.` } : null;
    }
    case 'forbidden-imports':
      return forbiddenImport(text, values.map(value => value.toLowerCase()));
    case 'forbidden-dependencies':
      return packageDependency(text, values.map(value => value.toLowerCase()), blocks);
    case 'structure':
      return values.every(value => blocks.some(block => block.language.toLowerCase() === value.toLowerCase()))
        ? null : { reason: 'One or more required fenced code block languages are missing.' };
    case 'pattern':
    case 'custom': {
      const match = compilePattern(config.pattern).exec(text);
      if (config.match === 'forbid') return match ? { index: match.index, reason: 'The forbidden pattern matched.' } : null;
      return match ? null : { reason: 'The required pattern did not match.' };
    }
  }
}

function evidenceAt(text, index, limit, blocks, sensitive) {
  if (index === undefined) return {};
  const start = index === 0 ? 0 : text.lastIndexOf('\n', index - 1) + 1;
  const end = text.indexOf('\n', index);
  const excerpt = sensitive ? '[Matched text withheld]' : text.slice(Math.max(start, index - 24), end < 0 ? undefined : end).trim()
    .replace(/\b(bearer\s+)[a-z0-9._~+\/-]{8,}/gi, '$1[withheld]')
    .replace(/\b((?:password|secret|api[_-]?key|access[_-]?token)\s*["']?\s*[:=]\s*)["']?[^\s"',;}]+/gi, '$1[withheld]')
    .slice(0, limit);
  const block = blocks.find(value => index >= value.offset && index < value.offset + value.text.length);
  return { excerpt, line: text.slice(block?.offset ?? 0, index).split('\n').length, code: Boolean(block) };
}

export function evaluate(raw, entries, { inputLimit, evidenceLimit }, anchored = []) {
  const truncated = raw.length > inputLimit;
  const text = raw.slice(0, inputLimit);
  const blocks = codeBlocks(text);
  const anchorIDs = new Set(anchored);
  return entries.map(({ rule, group, key }) => {
    const base = {
      key, ruleId: rule.id, keyword: group.keyword, description: rule.description,
      anchored: anchorIDs.has(key), status: 'UNCHECKED', reason: '',
    };
    if (rule.validationType === 'manual') return { ...base, status: 'MANUAL REVIEW', reason: 'This instruction requires human judgment.' };
    const violation = check(text, rule, blocks);
    if (violation === undefined) return { ...base, reason: 'No supported package manifest was found.' };
    // A truncated response can establish presence, but cannot establish absence.
    if (truncated && (!violation || violation.index === undefined)) return { ...base, reason: 'The response exceeded the validation limit.' };
    if (violation) return {
      ...base, status: 'VIOLATED', reason: violation.reason,
      ...evidenceAt(text, violation.index, evidenceLimit, blocks, rule.validationConfig.sensitive),
    };
    if (rule.validationConfig.sensitive) return { ...base, status: 'MANUAL REVIEW', reason: 'No configured pattern matched. Review the remaining security requirements manually.' };
    return { ...base, status: 'PASSED', reason: 'The configured check passed.' };
  });
}
