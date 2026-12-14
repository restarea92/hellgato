import { readFileSync, writeFileSync } from 'node:fs';

const output = process.argv[2];
if (!output) throw new Error('Expected a path for the generated installer messages.');

const lines = ['[CustomMessages]'];
const placeholders = /%LOCALAPPDATA%|%n|%[12](?!\d)/g;
const englishMessages = new Map();

for (const [locale, language] of [['en', 'english'], ['ko', 'korean']]) {
  const catalog = JSON.parse(readFileSync(new URL('../apps/stream-dog/locales/' + locale + '.json', import.meta.url), 'utf8'));
  const messages = Object.entries(catalog).filter(([key]) => key.startsWith('setup_'));
  if (!messages.length || (locale === 'ko' && messages.length !== englishMessages.size)) {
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
