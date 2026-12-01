'use strict';

const extensions = new Map(Object.entries({
  bash: 'sh bash zsh',
  c: 'c h',
  cmake: 'cmake',
  cpp: 'cc cpp cxx hh hpp hxx',
  csharp: 'cs',
  css: 'css',
  diff: 'diff patch',
  go: 'go',
  graphql: 'graphql gql',
  ini: 'ini cfg',
  java: 'java',
  javascript: 'js cjs mjs',
  json: 'json webmanifest',
  json5: 'json5',
  jsx: 'jsx',
  kotlin: 'kt kts',
  lua: 'lua',
  markdown: 'md markdown',
  markup: 'htm html xml plist xhtml',
  php: 'php',
  powershell: 'ps1 psm1 psd1',
  properties: 'properties',
  python: 'py pyw pyi',
  ruby: 'rb rake gemspec',
  rust: 'rs',
  sql: 'sql',
  swift: 'swift',
  toml: 'toml',
  tsx: 'tsx',
  typescript: 'ts cts mts',
  yaml: 'yaml yml',
}).flatMap(([language, suffixes]) => suffixes.split(' ').map(ext => [ext, language])));

const filenames = new Map(Object.entries({
  '.bashrc': 'bash',
  '.bash_profile': 'bash',
  '.zshrc': 'bash',
  '.zprofile': 'bash',
  '.dockerignore': 'ignore',
  '.gitignore': 'ignore',
  '.npmignore': 'ignore',
  '.editorconfig': 'editorconfig',
  'cmakelists.txt': 'cmake',
  dockerfile: 'docker',
  containerfile: 'docker',
  gemfile: 'ruby',
  rakefile: 'ruby',
  makefile: 'makefile',
  gnumakefile: 'makefile',
}));

const dependencies = {
  c: ['clike'],
  cpp: ['c'],
  csharp: ['clike'],
  go: ['clike'],
  java: ['clike'],
  javascript: ['clike', 'regex'],
  json5: ['json'],
  jsx: ['markup', 'javascript'],
  kotlin: ['clike'],
  markdown: ['markup', 'yaml'],
  php: ['markup-templating'],
  'markup-templating': ['markup'],
  ruby: ['clike'],
  tsx: ['jsx', 'typescript'],
  typescript: ['javascript'],
};

const tokenGroups = new Map(Object.entries({
  comment: 'comment',
  keyword: 'keyword', atrule: 'keyword', important: 'keyword', directive: 'keyword',
  string: 'string', char: 'string', 'attr-value': 'string', regex: 'string', inserted: 'string',
  number: 'literal', boolean: 'literal', constant: 'literal', symbol: 'literal', entity: 'literal',
  tag: 'literal', selector: 'literal', url: 'literal',
  function: 'function', 'function-variable': 'function', builtin: 'function',
  property: 'name', 'attr-name': 'name', 'class-name': 'name', namespace: 'name',
  deleted: 'deleted',
}));

function syntaxRanges(tokens, textLength) {
  // Limit the number of ranges sent to the renderer for densely tokenized files.
  const maxRanges = 12000;
  const groups = {};
  let count = 0;
  let offset = 0;

  function visit(token, group) {
    if (Array.isArray(token)) {
      for (const child of token) visit(child, group);
    } else if (typeof token === 'string') {
      const end = offset + token.length;
      if (group && end > offset) {
        const ranges = groups[group] ??= [];
        if (ranges.at(-1) === offset) {
          ranges[ranges.length - 1] = end;
        } else {
          if (++count > maxRanges) throw new Error('Too many syntax ranges');
          ranges.push(offset, end);
        }
      }
      offset = end;
    } else {
      const aliases = Array.isArray(token.alias) ? token.alias : [token.alias];
      const aliasGroup = aliases.map(alias => tokenGroups.get(alias)).find(Boolean);
      visit(token.content, tokenGroups.get(token.type) ?? aliasGroup ?? group);
    }
  }

  visit(tokens);
  return offset === textLength ? groups : null;
}

function loadGrammar(language) {
  if (Prism.languages[language]) return;
  for (const dependency of dependencies[language] ?? []) loadGrammar(dependency);
  importScripts(`../../node_modules/prismjs/components/prism-${language}.min.js`);
}

self.onmessage = ({ data: { name, text } }) => {
  const filename = name.toLowerCase();
  const dot = filename.lastIndexOf('.');
  const language = filenames.get(filename) ?? (dot > 0 ? extensions.get(filename.slice(dot + 1)) : undefined);
  if (!language) {
    self.postMessage(null);
    return;
  }

  try {
    self.Prism = { disableWorkerMessageHandler: true };
    importScripts('../../node_modules/prismjs/components/prism-core.min.js');
    loadGrammar(language);
    // Add CSS and JavaScript to the markup grammar for inline styles and scripts.
    if (language === 'markup' || language === 'php') {
      loadGrammar('css');
      loadGrammar('javascript');
    }
    // Some grammars (like JSX and PHP) adjust the token stream through hooks.
    const env = { code: text, grammar: Prism.languages[language], language };
    Prism.hooks.run('before-tokenize', env);
    env.tokens = Prism.tokenize(env.code, env.grammar);
    Prism.hooks.run('after-tokenize', env);
    self.postMessage(syntaxRanges(env.tokens, text.length));
  } catch {
    self.postMessage(null);
  }
};
