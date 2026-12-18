// Converts words-and-levels/unpleasant_words.txt between its committed form
// (each word base64-encoded, so nobody has to read the list by accident) and
// plaintext for editing. Comment lines (#) and blank lines pass through as-is.
//
//   node scripts/unpleasant-words.js decode < words-and-levels/unpleasant_words.txt > /tmp/plain.txt
//   (edit /tmp/plain.txt)
//   node scripts/unpleasant-words.js encode < /tmp/plain.txt > words-and-levels/unpleasant_words.txt

import { readFileSync } from 'node:fs';

const mode = process.argv[2];
if (mode !== 'encode' && mode !== 'decode') {
  console.error('Usage: node scripts/unpleasant-words.js encode|decode < input > output');
  process.exit(1);
}

const convert = mode === 'encode'
  ? line => Buffer.from(line, 'utf8').toString('base64')
  : line => Buffer.from(line, 'base64').toString('utf8');

const input = readFileSync(0, 'utf8');
const output = input.split('\n').map(line => {
  const trimmed = line.trim();
  return trimmed === '' || trimmed.startsWith('#') ? line : convert(trimmed);
});
process.stdout.write(output.join('\n'));
