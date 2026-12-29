import { BridgeConfigError } from './errors.js';
import { isWellFormedUnicode, validateSafeRepoPath } from './paths.js';

export interface PathAuthorizer {
  /**
   * Returns true only when the path is safe and falls inside a content,
   * singleton or media location derived from the Keystatic schema.
   */
  isAllowed(path: string): boolean;
}

type Glob = '*' | '**';

interface CollectionRule {
  readonly kind: 'collection';
  readonly base: readonly string[];
  readonly suffix: readonly string[];
  readonly glob: Glob;
  readonly extension: string;
  readonly indexLayout: boolean;
  readonly colocated: boolean;
}

interface SingletonRule {
  readonly kind: 'singleton';
  readonly base: readonly string[];
  readonly extension: string;
  readonly indexLayout: boolean;
  readonly colocated: boolean;
}

interface PrefixRule {
  readonly kind: 'prefix';
  readonly prefix: readonly string[];
}

type Rule = CollectionRule | SingletonRule | PrefixRule;

interface Scope {
  readonly kind: 'collection' | 'singleton' | 'media';
  readonly segments: readonly string[];
}

// eslint-disable-next-line no-control-regex -- intentionally rejects control and bidi-format characters.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const RESERVED_SEGMENTS = new Set(['.git', '.gitmodules']);
const GLOB_CHARS = /[*?[\]{}]/;
const EXTENSION_PATTERN = /^\.[A-Za-z0-9][A-Za-z0-9_-]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(object: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function validateSchemaSegment(segment: string, label: string, allowGlob: boolean): string {
  if (segment.length === 0) {
    throw new BridgeConfigError(`${label} must not contain empty path segments.`);
  }
  if (segment === '.' || segment === '..') {
    throw new BridgeConfigError(`${label} must not contain "." or ".." segments.`);
  }
  if (segment.includes('\\')) {
    throw new BridgeConfigError(`${label} must not contain backslashes.`);
  }
  if (segment.includes('%')) {
    throw new BridgeConfigError(`${label} must not contain percent-encoded characters.`);
  }
  if (
    UNSAFE_CHARS.test(segment) ||
    !isWellFormedUnicode(segment) ||
    segment.normalize('NFC') !== segment
  ) {
    throw new BridgeConfigError(
      `${label} must use unambiguous normalized Unicode without control characters.`,
    );
  }
  if (RESERVED_SEGMENTS.has(segment.toLowerCase())) {
    throw new BridgeConfigError(`${label} must not reference Git metadata paths.`);
  }
  if (segment === '*' || segment === '**') {
    if (allowGlob) return segment;
    throw new BridgeConfigError(`${label} must not contain glob wildcards.`);
  }
  if (GLOB_CHARS.test(segment)) {
    throw new BridgeConfigError(`${label} contains an unsupported glob pattern.`);
  }
  return segment;
}

interface ParsedSchemaPath {
  readonly segments: readonly string[];
  readonly trailingSlash: boolean;
}

function parseSchemaPath(
  raw: unknown,
  label: string,
  options: { readonly allowGlob: boolean; readonly maxPathBytes: number },
): ParsedSchemaPath {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BridgeConfigError(`${label} must be a non-empty repository-relative path.`);
  }
  if (raw.startsWith('/')) {
    throw new BridgeConfigError(`${label} must be repository-relative, not absolute.`);
  }

  let value = raw;
  while (value.startsWith('./')) value = value.slice(2);
  if (value.startsWith('/')) {
    throw new BridgeConfigError(`${label} must be repository-relative, not absolute.`);
  }

  const trailingSlash = value.endsWith('/');
  value = value.replace(/\/+$/, '');
  if (value.length === 0) {
    throw new BridgeConfigError(`${label} must not be the repository root.`);
  }

  const segments = value.split('/').map((segment) => {
    if ((segment === '*' || segment === '**') && options.allowGlob) return segment;
    return validateSchemaSegment(segment, label, options.allowGlob);
  });

  const normalized = segments.join('/');
  const validation = validateSafeRepoPath(normalized, options.maxPathBytes);
  if (!validation.ok) {
    throw new BridgeConfigError(`${label} is not a safe repository path.`);
  }
  return { segments, trailingSlash };
}

function normalizeDirectory(raw: unknown, label: string, maxPathBytes: number): readonly string[] {
  return parseSchemaPath(raw, label, { allowGlob: false, maxPathBytes }).segments;
}

function resolveFormat(entry: Record<string, unknown>, label: string): string {
  const format = entry.format;
  if (format === undefined) return '.yaml';

  if (typeof format === 'string') {
    if (format !== 'yaml' && format !== 'json') {
      throw new BridgeConfigError(`${label}.format is not a supported data format.`);
    }
    return `.${format}`;
  }

  if (!isPlainObject(format)) {
    throw new BridgeConfigError(`${label}.format must be "yaml", "json", or a format object.`);
  }
  for (const key of Object.keys(format)) {
    if (key !== 'data' && key !== 'contentField') {
      throw new BridgeConfigError(`${label}.format contains an unsupported option.`);
    }
  }

  const data = format.data ?? 'yaml';
  if (data !== 'yaml' && data !== 'json') {
    throw new BridgeConfigError(`${label}.format.data must be "yaml" or "json".`);
  }

  if (format.contentField === undefined) return `.${data}`;

  let contentPath: string[];
  if (typeof format.contentField === 'string') {
    contentPath = [format.contentField];
  } else if (
    Array.isArray(format.contentField) &&
    format.contentField.length > 0 &&
    format.contentField.every((part): part is string => typeof part === 'string' && part.length > 0)
  ) {
    contentPath = [...format.contentField];
  } else {
    throw new BridgeConfigError(
      `${label}.format.contentField must be a field name or non-empty path.`,
    );
  }

  return resolveContentExtension(entry.schema, contentPath, label);
}

function resolveContentExtension(schema: unknown, path: readonly string[], label: string): string {
  if (!isPlainObject(schema)) {
    throw new BridgeConfigError(`${label}.schema must be an object.`);
  }
  return resolveContentExtensionFromField(
    { kind: 'object', fields: schema },
    path,
    `${label}.format.contentField`,
  );
}

function resolveContentExtensionFromField(
  field: unknown,
  path: readonly string[],
  label: string,
): string {
  const [head, ...tail] = path;
  if (head === undefined) {
    if (!isPlainObject(field) || field.kind !== 'form' || field.formKind !== 'content') {
      throw new BridgeConfigError(`${label} must point to a Keystatic content field.`);
    }
    const extension = field.contentExtension;
    if (typeof extension !== 'string' || !EXTENSION_PATTERN.test(extension)) {
      throw new BridgeConfigError(
        `${label} resolved to a content field with an invalid extension.`,
      );
    }
    return extension;
  }

  if (!isPlainObject(field)) {
    throw new BridgeConfigError(`${label} does not point to a content field.`);
  }

  if (field.kind === 'object') {
    const fields = field.fields;
    if (!isPlainObject(fields) || !hasOwn(fields, head)) {
      throw new BridgeConfigError(`${label} references a field that does not exist.`);
    }
    return resolveContentExtensionFromField(fields[head], tail, label);
  }

  if (field.kind === 'conditional' && head === 'value') {
    const values = field.values;
    if (!isPlainObject(values) || Object.keys(values).length === 0) {
      throw new BridgeConfigError(`${label} resolves through an unsupported conditional field.`);
    }
    const extensions = new Set<string>();
    for (const value of Object.values(values)) {
      extensions.add(resolveContentExtensionFromField(value, tail, label));
    }
    if (extensions.size !== 1) {
      throw new BridgeConfigError(
        `${label} has conflicting content extensions across conditional branches.`,
      );
    }
    const [extension] = extensions;
    if (extension === undefined) {
      throw new BridgeConfigError(`${label} does not point to a content field.`);
    }
    return extension;
  }

  throw new BridgeConfigError(`${label} does not point to a supported content field path.`);
}

function collectMediaDirectories(
  schema: Record<string, unknown>,
  label: string,
  maxPathBytes: number,
): { directories: string[]; needsColocation: boolean } {
  const directories = new Set<string>();
  const active = new Set<object>();
  // Keystatic writes entry-relative files (content/assets bodies, component
  // assets and asset fields without an explicit directory) beneath the entry
  // directory. Only schemas that actually use such fields may access siblings
  // of their data file.
  let needsColocation = false;

  const walk = (field: unknown, fieldLabel: string): void => {
    if (!isPlainObject(field)) {
      throw new BridgeConfigError(`${fieldLabel} has an unsupported schema shape.`);
    }
    if (active.has(field)) {
      throw new BridgeConfigError(`${fieldLabel} contains a cyclic schema.`);
    }
    active.add(field);
    try {
      const kind = field.kind;
      if (typeof kind !== 'string') {
        throw new BridgeConfigError(`${fieldLabel} is missing a supported field kind.`);
      }

      switch (kind) {
        case 'form': {
          const formKind = field.formKind;
          if (formKind === undefined || formKind === 'slug') return;
          if (formKind === 'asset') {
            if (field.directory === undefined) {
              needsColocation = true;
              return;
            }
            const dir = normalizeDirectory(
              field.directory,
              `${fieldLabel}.directory`,
              maxPathBytes,
            );
            directories.add(dir.join('/'));
            return;
          }
          if (formKind === 'content' || formKind === 'assets') {
            needsColocation = true;
            if (formKind === 'content' && field.contentExtension !== undefined) {
              if (
                typeof field.contentExtension !== 'string' ||
                !EXTENSION_PATTERN.test(field.contentExtension)
              ) {
                throw new BridgeConfigError(`${fieldLabel}.contentExtension is invalid.`);
              }
            }
            const declared = field.directories;
            if (declared === undefined) return;
            if (!Array.isArray(declared)) {
              throw new BridgeConfigError(
                `${fieldLabel}.directories must be an array of directories.`,
              );
            }
            for (const dirRaw of declared) {
              const dir = normalizeDirectory(dirRaw, `${fieldLabel}.directories`, maxPathBytes);
              directories.add(dir.join('/'));
            }
            return;
          }
          throw new BridgeConfigError(`${fieldLabel} uses an unsupported form field kind.`);
        }
        case 'object': {
          const fields = field.fields;
          if (!isPlainObject(fields)) {
            throw new BridgeConfigError(`${fieldLabel}.fields must be an object.`);
          }
          for (const [name, child] of Object.entries(fields)) {
            walk(child, `${fieldLabel}.${name}`);
          }
          return;
        }
        case 'array': {
          walk(field.element, `${fieldLabel}[]`);
          return;
        }
        case 'conditional': {
          const values = field.values;
          if (!isPlainObject(values)) {
            throw new BridgeConfigError(`${fieldLabel}.values must be an object.`);
          }
          for (const [name, child] of Object.entries(values)) {
            walk(child, `${fieldLabel}.${name}`);
          }
          return;
        }
        case 'child': {
          return;
        }
        default:
          throw new BridgeConfigError(`${fieldLabel} uses an unsupported field kind.`);
      }
    } finally {
      active.delete(field);
    }
  };

  for (const [name, field] of Object.entries(schema)) {
    walk(field, `${label}.schema.${name}`);
  }
  return { directories: [...directories], needsColocation };
}

function parseCollectionRule(
  name: string,
  entry: Record<string, unknown>,
  maxPathBytes: number,
): { rule: CollectionRule; scope: Scope; mediaDirs: string[] } {
  const label = `keystatic.collections.${name}`;
  const schema = entry.schema;
  if (!isPlainObject(schema)) {
    throw new BridgeConfigError(`${label}.schema must be an object.`);
  }
  const configuredPath = entry.path ?? `${name}/*/`;
  const parsed = parseSchemaPath(configuredPath, `${label}.path`, {
    allowGlob: true,
    maxPathBytes,
  });

  const wildcardIndices: number[] = [];
  for (let i = 0; i < parsed.segments.length; i += 1) {
    const segment = parsed.segments[i];
    if (segment === '*' || segment === '**') wildcardIndices.push(i);
  }
  if (wildcardIndices.length !== 1) {
    throw new BridgeConfigError(
      `${label}.path must contain exactly one "*" or "**" collection glob segment.`,
    );
  }
  const wildcardIndex = wildcardIndices[0];
  if (wildcardIndex === undefined) {
    throw new BridgeConfigError(`${label}.path is invalid.`);
  }
  const glob = parsed.segments[wildcardIndex] as Glob;
  const base = parsed.segments.slice(0, wildcardIndex);
  const suffix = parsed.segments.slice(wildcardIndex + 1);

  if (base.length === 0) {
    throw new BridgeConfigError(
      `${label}.path must place the collection inside a named directory.`,
    );
  }
  if (glob === '**' && suffix.length > 0) {
    throw new BridgeConfigError(
      `${label}.path cannot combine "**" with a trailing path suffix; this shape is unsupported.`,
    );
  }

  const extension = resolveFormat(entry, label);
  const media = collectMediaDirectories(schema, label, maxPathBytes);
  const rule: CollectionRule = {
    kind: 'collection',
    base,
    suffix,
    glob,
    extension,
    indexLayout: parsed.trailingSlash,
    colocated: media.needsColocation,
  };
  return {
    rule,
    scope: { kind: 'collection', segments: base },
    mediaDirs: media.directories,
  };
}

function parseSingletonRule(
  name: string,
  entry: Record<string, unknown>,
  maxPathBytes: number,
): { rule: SingletonRule; scope: Scope; mediaDirs: string[] } {
  const label = `keystatic.singletons.${name}`;
  const schema = entry.schema;
  if (!isPlainObject(schema)) {
    throw new BridgeConfigError(`${label}.schema must be an object.`);
  }
  const configuredPath = entry.path ?? `${name}/`;
  const parsed = parseSchemaPath(configuredPath, `${label}.path`, {
    allowGlob: false,
    maxPathBytes,
  });
  const extension = resolveFormat(entry, label);
  const media = collectMediaDirectories(schema, label, maxPathBytes);
  const rule: SingletonRule = {
    kind: 'singleton',
    base: parsed.segments,
    extension,
    indexLayout: parsed.trailingSlash,
    colocated: media.needsColocation,
  };
  return {
    rule,
    scope: { kind: 'singleton', segments: parsed.segments },
    mediaDirs: media.directories,
  };
}

function prefixMatches(prefix: readonly string[], segments: readonly string[]): boolean {
  if (segments.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (segments[i] !== prefix[i]) return false;
  }
  return true;
}

function equalSegments(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function segmentsOverlap(a: readonly string[], b: readonly string[]): boolean {
  return prefixMatches(a, b) || prefixMatches(b, a);
}

function matchesCollection(rule: CollectionRule, segments: readonly string[]): boolean {
  if (!prefixMatches(rule.base, segments)) return false;
  const rest = segments.slice(rule.base.length);
  if (rest.length === 0) return false;

  if (rule.glob === '*') {
    if (rule.indexLayout) {
      // Entry directory is base/<slug>/<suffix>; the data file is index<ext>.
      const entryPrefixLength = 1 + rule.suffix.length;
      if (rest.length < entryPrefixLength + 1) return false;
      if (!equalSegments(rest.slice(1, 1 + rule.suffix.length), rule.suffix)) return false;
      if (rule.colocated) return true;
      const last = rest[rest.length - 1];
      return rest.length === entryPrefixLength + 1 && last === `index${rule.extension}`;
    }

    if (rest.length === 1 + rule.suffix.length) {
      if (rule.suffix.length === 0) {
        const last = rest[0];
        if (last === undefined) return false;
        return last.endsWith(rule.extension) && last.length > rule.extension.length;
      }
      const tail = rest[rest.length - 1];
      const expectedTail = `${rule.suffix[rule.suffix.length - 1] ?? ''}${rule.extension}`;
      if (tail !== expectedTail) return false;
      return equalSegments(rest.slice(1, 1 + rule.suffix.length - 1), rule.suffix.slice(0, -1));
    }

    // Files beneath base/<slug>/<suffix>/ are co-located with the entry and only
    // permitted when the schema actually stores entry-relative files.
    if (!rule.colocated) return false;
    if (rest.length >= 1 + rule.suffix.length + 1) {
      return equalSegments(rest.slice(1, 1 + rule.suffix.length), rule.suffix);
    }
    return false;
  }

  // glob === '**' (no trailing suffix is supported for this glob).
  if (rule.indexLayout) {
    if (rest.length < 2) return false;
    if (rule.colocated) return true;
    const last = rest[rest.length - 1];
    return last === `index${rule.extension}`;
  }
  if (rule.colocated && rest.length >= 2) return true;
  const last = rest[rest.length - 1];
  if (last === undefined) return false;
  return last.endsWith(rule.extension) && last.length > rule.extension.length;
}

function matchesSingleton(rule: SingletonRule, segments: readonly string[]): boolean {
  if (rule.indexLayout) {
    // Data file is <base>/index<ext>; siblings beneath <base>/ require schema support.
    if (!prefixMatches(rule.base, segments) || segments.length < rule.base.length + 1) return false;
    if (rule.colocated) return true;
    const last = segments[segments.length - 1];
    return segments.length === rule.base.length + 1 && last === `index${rule.extension}`;
  }
  // Outer layout: data file is <base-with-extension>, co-located files live under <base>/...
  if (
    rule.colocated &&
    prefixMatches(rule.base, segments) &&
    segments.length >= rule.base.length + 1
  ) {
    return true;
  }
  if (segments.length !== rule.base.length) return false;
  for (let i = 0; i < rule.base.length - 1; i += 1) {
    if (segments[i] !== rule.base[i]) return false;
  }
  const lastSegment = segments[segments.length - 1];
  const lastBase = rule.base[rule.base.length - 1];
  if (lastSegment === undefined || lastBase === undefined) return false;
  return lastSegment === `${lastBase}${rule.extension}`;
}

function matchesPrefix(rule: PrefixRule, segments: readonly string[]): boolean {
  return prefixMatches(rule.prefix, segments) && segments.length > rule.prefix.length;
}

export function createPathAuthorizer(config: unknown, maxPathBytes: number): PathAuthorizer {
  if (!isPlainObject(config)) {
    throw new BridgeConfigError('`keystatic` must be an existing Keystatic config object.');
  }
  const storage = config.storage;
  if (!isPlainObject(storage) || storage.kind !== 'local') {
    throw new BridgeConfigError(
      '`keystatic.storage.kind` must be "local": the bridge serves the local Keystatic editor protocol.',
    );
  }
  if (storage.pathPrefix !== undefined) {
    throw new BridgeConfigError(
      '`keystatic.storage.pathPrefix` is not supported for local storage because paths must be unambiguous.',
    );
  }

  const collectionsRaw = config.collections;
  const singletonsRaw = config.singletons;
  if (collectionsRaw !== undefined && !isPlainObject(collectionsRaw)) {
    throw new BridgeConfigError('`keystatic.collections` must be an object when provided.');
  }
  if (singletonsRaw !== undefined && !isPlainObject(singletonsRaw)) {
    throw new BridgeConfigError('`keystatic.singletons` must be an object when provided.');
  }

  const collections = collectionsRaw ?? {};
  const singletons = singletonsRaw ?? {};
  const collectionNames = Object.keys(collections);
  const singletonNames = Object.keys(singletons);
  if (collectionNames.length === 0 && singletonNames.length === 0) {
    throw new BridgeConfigError(
      '`keystatic` must declare at least one collection or singleton so paths can be scoped.',
    );
  }

  const rules: Rule[] = [];
  const scopes: Scope[] = [];

  for (const name of collectionNames) {
    const entry = collections[name];
    if (!isPlainObject(entry)) {
      throw new BridgeConfigError(`keystatic.collections.${name} must be an object.`);
    }
    const parsed = parseCollectionRule(name, entry, maxPathBytes);
    rules.push(parsed.rule);
    scopes.push(parsed.scope);
    for (const dir of parsed.mediaDirs) {
      rules.push({ kind: 'prefix', prefix: dir.split('/') });
      scopes.push({ kind: 'media', segments: dir.split('/') });
    }
  }

  for (const name of singletonNames) {
    const entry = singletons[name];
    if (!isPlainObject(entry)) {
      throw new BridgeConfigError(`keystatic.singletons.${name} must be an object.`);
    }
    const parsed = parseSingletonRule(name, entry, maxPathBytes);
    rules.push(parsed.rule);
    scopes.push(parsed.scope);
    for (const dir of parsed.mediaDirs) {
      rules.push({ kind: 'prefix', prefix: dir.split('/') });
      scopes.push({ kind: 'media', segments: dir.split('/') });
    }
  }

  const uniqueScopes: Scope[] = [];
  const seenMedia = new Set<string>();
  for (const scope of scopes) {
    if (scope.kind === 'media') {
      const key = scope.segments.join('/');
      if (seenMedia.has(key)) continue;
      seenMedia.add(key);
    }
    uniqueScopes.push(scope);
  }

  for (let i = 0; i < uniqueScopes.length; i += 1) {
    const a = uniqueScopes[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < uniqueScopes.length; j += 1) {
      const b = uniqueScopes[j];
      if (b === undefined) continue;
      // Nested/identical media directories describe a union of permitted media paths.
      if (a.kind === 'media' && b.kind === 'media') continue;
      if (segmentsOverlap(a.segments, b.segments)) {
        throw new BridgeConfigError(
          'The Keystatic schema declares overlapping content or media locations; this is ambiguous and unsupported.',
        );
      }
    }
  }

  return {
    isAllowed(path: string): boolean {
      const validation = validateSafeRepoPath(path, maxPathBytes);
      if (!validation.ok) return false;
      const segments = validation.segments;
      for (const rule of rules) {
        if (rule.kind === 'collection') {
          if (matchesCollection(rule, segments)) return true;
        } else if (rule.kind === 'singleton') {
          if (matchesSingleton(rule, segments)) return true;
        } else if (matchesPrefix(rule, segments)) {
          return true;
        }
      }
      return false;
    },
  };
}
