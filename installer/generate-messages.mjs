import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const output = process.argv[2];
if (!output) throw new Error('Expected a path for the generated installer messages.');

const languages = [
  ['ko', 'korean', 'Languages\\Korean.isl'],
  ['en', 'english', 'Default.isl'],
  ['ja', 'japanese', 'Languages\\Japanese.isl'],
  ['zh-Hans', 'chinesesimplified', 'ChineseSimplified.isl'],
  ['zh-Hant', 'chinesetraditional', 'ChineseTraditional.isl'],
  ['de', 'german', 'Languages\\German.isl'],
  ['es', 'spanish', 'Languages\\Spanish.isl'],
  ['fr', 'french', 'Languages\\French.isl'],
];

const lines = ['[Languages]'];
for (const [, language, file] of languages) {
  // Inno Setup 6.7.3 does not ship the Chinese language files.
  const path = file.startsWith('Chinese')
    ? fileURLToPath(new URL('../vendor/inno-setup/' + file, import.meta.url))
    : 'compiler:' + file;
  lines.push('Name: "' + language + '"; MessagesFile: "' + path + '"');
}
lines.push('', '[CustomMessages]');
const placeholders = /%LOCALAPPDATA%|%n|%[12](?!\d)/g;
const englishMessages = new Map();

// Validate translations against English independently of the display order.
for (const [locale, language] of languages.toSorted(([a], [b]) => Number(b === 'en') - Number(a === 'en'))) {
  lines.push(language + '.LanguageCode=' + locale);
  const catalog = JSON.parse(readFileSync(new URL('../apps/stream-dog/locales/' + locale + '.json', import.meta.url), 'utf8'));
  const messages = Object.entries(catalog).filter(([key]) => key.startsWith('setup_'));
  if (!messages.length || (locale !== 'en' && messages.length !== englishMessages.size)) {
    throw new Error('The installer locales must define the same setup messages.');
  }

  for (const [key, value] of messages) {
    if (!/^setup_[a-z][a-z0-9_]*$/.test(key) || typeof value !== 'string' || !value.trim() ||
        /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}{}<>]/u.test(value) || value.trimEnd().endsWith('\\') ||
        value.replace(placeholders, '').includes('%')) {
      throw new Error('Invalid installer message: ' + locale + ' ' + JSON.stringify(key));
    }
    const tokens = (value.match(placeholders) ?? []).sort().join(' ');
    if (locale === 'en') {
      englishMessages.set(key, tokens);
    } else if (englishMessages.get(key) !== tokens) {
      throw new Error('Installer locales must use the same key and placeholders: ' + key);
    }
    lines.push(language + '.' + key + '=' + value);
  }
}

writeFileSync(output, '\uFEFF' + lines.join('\r\n') + '\r\n', { flag: 'wx' });
