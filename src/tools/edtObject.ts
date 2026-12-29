import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { normalize1CKind, resolveMetadataRoot } from '../context/metadataParser';
import { inspect1CWorkspace } from '../context/workspaceContext';
import { slash } from '../project/model';
import { edtPath, source } from './edtWorkspace';

interface Parser {
  onopentag: (node: { name: string; attributes: Record<string, string> }) => void;
  onclosetag: () => void;
  ontext: (text: string) => void;
  oncdata: (text: string) => void;
  write(text: string): Parser;
  close(): void;
}
const sax: { parser(strict: boolean, options: { strictEntities: boolean }): Parser } = require('sax');

// EDT's BM numbers are local to its model. Kent addresses a top-level resource
// by project and relative path. The 48-bit value survives JSON number conversion.
function resourceId(project: string, relative: string) {
  return createHash('sha256').update(project + '/' + relative).digest().readUIntBE(0, 6);
}

// Read only the descriptor's own fields. Nested attributes, forms and table
// sections have their own names/UUIDs and must never identify the parent.
function descriptor(text: string, edt: boolean) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return;
  const parser = sax.parser(true, { strictEntities: true });
  const tags: string[] = [];
  let type = '', uuid = '', name = '', comment = '', value = '', language = '', translation = '';
  const synonym: Record<string, string> = Object.create(null);
  const depth = edt ? 1 : 2;
  parser.onopentag = node => {
    const tag = node.name.split(':').pop()!;
    tags.push(tag);
    if (tags.length > 256) throw Error('Некорректная вложенность метаданных.');
    value = '';
    if (tags.length === depth && (edt || tags[0] === 'MetaDataObject')) {
      if (type) throw Error('В файле несколько объектов метаданных.');
      type = tag;
      uuid = node.attributes.uuid ?? '';
    }
  };
  parser.ontext = parser.oncdata = part => { value += part; };
  parser.onclosetag = () => {
    const key = tags.slice(depth).join('.').toLowerCase();
    const prefix = edt ? '' : 'properties.';
    if (key === prefix + 'name') name = value.trim();
    if (key === prefix + 'comment') comment = value;
    const pair = edt ? 'synonym' : 'properties.synonym.item';
    if (key === pair + (edt ? '.key' : '.lang')) language = value;
    if (key === pair + (edt ? '.value' : '.content')) translation = value;
    if (key === pair) {
      if (language) synonym[language] = translation;
      language = translation = '';
    }
    tags.pop();
    value = '';
  };
  try { parser.write(text).close(); } catch { return; }
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(uuid) || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)) return;
  return { type, id: uuid.toLowerCase(), name, comment: comment || undefined,
    synonym: Object.keys(synonym).length ? synonym : undefined };
}

export async function readObject(root: string, project: string, relative: string) {
  const file = await edtPath(root, relative);
  const stat = await fs.lstat(file).catch(() => undefined);
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) return;
  const edt = relative.endsWith('.mdo');
  const model = descriptor((await source(file)).text, edt);
  const kind = model && normalize1CKind(model.type);
  if (!model || !kind || path.basename(relative, edt ? '.mdo' : '.xml') !== model.name ||
      relative.split('/').at(edt ? -3 : -2) !== kind) return;
  const fqn = model.type + '.' + model.name;
  return {
    resource_uri: 'bm://' + project + '/' + fqn + '#/', fqn, is_top: true,
    top_object_id: resourceId(project, relative), path: file,
    object_model: { namespace: project, fullQualifiedName: fqn, path: relative, ...model },
  };
}

export async function findObjectById(root: string, project: string, id: number, signal?: AbortSignal) {
  if (!Number.isSafeInteger(id) || id < 0 || id >= 2 ** 48) return;
  const { type, searchRoot } = await resolveMetadataRoot(root);
  if (type !== 'edt' && type !== 'configurator') return;
  await edtPath(root, searchRoot, true);
  // Match the same per-kind window used by find1CEntities.
  const { metadataKinds } = await inspect1CWorkspace(root, 5000);
  let match: string | undefined;
  for (const [kind, names] of Object.entries(metadataKinds)) {
    for (const name of names) {
      signal?.throwIfAborted();
      const rel = slash(path.relative(root, path.join(searchRoot, kind,
        type === 'edt' ? path.join(name, name + '.mdo') : name + '.xml')));
      if (resourceId(project, rel) !== id) continue;
      if (match && match !== rel) throw Error('Неоднозначный идентификатор объекта.');
      match = rel;
    }
  }
  return match ? readObject(root, project, match) : undefined;
}
