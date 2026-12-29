interface Parser {
  onerror: (error: Error) => void;
  onopentag: (node: { name: string }) => void;
  onclosetag: () => void;
  ontext: (text: string) => void;
  oncdata: (text: string) => void;
  write(text: string): Parser;
  close(): void;
}

const sax: { parser(strict: boolean, options: { strictEntities: boolean }): Parser } = require('sax');

// For bounded project descriptors only. Read leaf text (including empty
// values), decode XML entities, ignore comments and never resolve a DTD.
export function xmlFields(text: string, field: (key: string, value: string) => void) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return false;
  const parser = sax.parser(true, { strictEntities: true });
  const tags: string[] = [];
  let value: string | undefined, seenRoot = false;
  parser.onerror = error => { throw error; };
  parser.onopentag = ({ name }) => {
    if (tags.length >= 64 || (!tags.length && seenRoot)) throw Error('Некорректная структура XML.');
    seenRoot = true;
    tags.push(name);
    value = '';
  };
  parser.ontext = parser.oncdata = part => { if (value !== undefined) value += part; };
  parser.onclosetag = () => {
    if (value !== undefined) field(tags.join('/'), value);
    tags.pop();
    value = undefined;
  };
  try { parser.write(text.replace(/\r\n?/g, '\n')).close(); } catch { return false; }
  return seenRoot && !tags.length;
}
