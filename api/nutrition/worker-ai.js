import crypto from 'node:crypto';
import { assertValid } from './core/contracts.js';
import {
  canonicalJson,
  check,
  isText,
  journalPartitionId,
  jsonClone,
  libraryPartitionId,
} from './core/persistence-contract.js';
import { prepareCommit } from './core/persistence-commit.js';
import { decodePartition, encodePartition } from './core/serialization.js';
import {
  validateFood,
  validateFoodEntry,
  validateNutritionGoal,
  validateRecipe,
} from './core/validate.js';
import { NutritionHttpError } from './protocol.js';

const AI_DEVICE_ID = 'opengym-ai';
const MAX_SHARDS = 1900;

const VALIDATORS = Object.freeze({
  foodEntries: validateFoodEntry,
  customFoods: validateFood,
  savedFoods: validateFood,
  recipes: validateRecipe,
  nutritionGoals: validateNutritionGoal,
});

function buildFieldsMap(value, stamp, previous = null, previousMarker = null) {
  const fields = Object.create(null);
  for (const field of Object.keys(value)) {
    if (field === 'id' || field === 'schemaVersion') continue;
    if (previous && Object.hasOwn(previous, field) && canonicalJson(previous[field]) === canonicalJson(value[field])) {
      fields[field] = previousMarker?.fields && Object.hasOwn(previousMarker.fields, field)
        ? previousMarker.fields[field]
        : (previousMarker?.stamp ?? stamp);
    } else {
      fields[field] = stamp;
    }
  }
  return fields;
}

function preserveExistingKeys(previous, value) {
  const merged = jsonClone(value);
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(merged, key)) {
      merged[key] = jsonClone(previous[key]);
    }
  }
  return merged;
}

/**
 * Reads selected nutrition partitions inside the locked worker process.
 * Supports targeted `findEntryId` scans and month filtering to keep IPC payloads small.
 */
export async function runAiRead(store, job) {
  const state = await store.head();
  if (state.status === 'uninitialized') {
    return { status: 'uninitialized', head: null, commitId: null, domains: [] };
  }
  if (state.status === 'recovery-required') {
    throw new NutritionHttpError(503, 'nutrition-recovery-required');
  }

  const manifest = await store.manifest(state.head.manifestDigest);
  const { includeLibrary = true, months = null, findEntryId = null } = job.query ?? {};

  if (isText(findEntryId)) {
    for (const ref of manifest.partitions) {
      if (!ref.id.startsWith('journal-')) continue;
      const part = await store.partition(ref.digest, state.head.manifestDigest);
      const domain = await decodePartition(part);
      if ((domain.records.foodEntries ?? []).some(row => row.id === findEntryId)) {
        return {
          status: state.status,
          head: state.head,
          commitId: state.head.commitId,
          domains: [domain],
        };
      }
    }
    return { status: state.status, head: state.head, commitId: state.head.commitId, domains: [] };
  }

  const monthSet = Array.isArray(months) ? new Set(months) : null;
  const domains = [];
  for (const ref of manifest.partitions) {
    const isLib = ref.id.startsWith('library-');
    const isJournal = ref.id.startsWith('journal-');
    if (isLib && !includeLibrary) continue;
    if (isJournal && monthSet !== null && !monthSet.has(ref.id.slice(8, 15))) continue;
    if (!isLib && !isJournal) continue;
    const part = await store.partition(ref.digest, state.head.manifestDigest);
    domains.push(await decodePartition(part));
  }

  return {
    status: state.status,
    head: state.head,
    commitId: state.head.commitId,
    domains,
  };
}

/**
 * Applies 1..50 validated record mutations atomically and publishes a new CAS commit.
 * Streams existing partitions one at a time so worker heap stays well below 128 MiB.
 */
export async function runAiMutate(store, job) {
  const commands = job.commands;
  if (!Array.isArray(commands) || commands.length < 1 || commands.length > 50) {
    throw new NutritionHttpError(400, 'nutrition-invalid', {
      issues: [{ path: 'commands', code: 'invalid_ai_batch' }],
    });
  }

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i];
    if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) {
      throw new NutritionHttpError(400, 'nutrition-invalid', {
        issues: [{ path: `commands[${i}]`, code: 'object_required' }],
      });
    }
    const { collection, id, value } = cmd;
    check(Object.hasOwn(VALIDATORS, collection), `commands[${i}].collection`, 'unsupported_collection');
    check(isText(id), `commands[${i}].id`, 'text_required');
    if (value !== null) {
      check(value && typeof value === 'object' && !Array.isArray(value), `commands[${i}].value`, 'object_required');
      check(value.id === id, `commands[${i}].value.id`, 'record_id_mismatch');
      assertValid(VALIDATORS[collection](value, `commands[${i}].value`));
    }
  }

  const state = await store.head();
  if (state.status === 'recovery-required') {
    throw new NutritionHttpError(503, 'nutrition-recovery-required');
  }
  const baseManifest = state.head ? await store.manifest(state.head.manifestDigest) : null;

  const targetKeys = new Set(commands.map(cmd => JSON.stringify([cmd.collection, cmd.id])));
  const targetMonths = new Set(
    commands
      .filter(cmd => cmd.collection === 'foodEntries' && cmd.value !== null && typeof cmd.value?.d === 'string')
      .map(cmd => cmd.value.d.slice(0, 7))
  );
  const needsLibraryShard = commands.some(cmd => cmd.collection !== 'foodEntries' && cmd.value !== null);

  let highest = 0;
  const tombstonedKeys = new Set();
  const locationMap = new Map();
  const hydratedDomains = new Map();

  for (const ref of baseManifest?.partitions ?? []) {
    const part = await store.partition(ref.digest, baseManifest.integrity.digest);
    const domain = await decodePartition(part);

    for (const marker of domain.sync.edits) {
      highest = Math.max(
        highest,
        marker.stamp.counter,
        ...Object.values(marker.fields ?? {}).map(s => s.counter)
      );
    }
    for (const marker of domain.sync.tombstones) {
      highest = Math.max(highest, marker.stamp.counter);
      tombstonedKeys.add(JSON.stringify([marker.collection, marker.id]));
    }

    let retain = false;
    if (needsLibraryShard && domain.id.startsWith('library-ai-')) retain = true;
    if (
      domain.id.startsWith('journal-') &&
      targetMonths.has(domain.id.slice(8, 15)) &&
      domain.id.slice(16).startsWith('ai-')
    ) {
      retain = true;
    }

    for (const [collection, rows] of Object.entries(domain.records)) {
      if (collection === 'nutritionSettings') {
        locationMap.set(JSON.stringify([collection, '$']), domain.id);
        continue;
      }
      for (const row of rows) {
        const key = JSON.stringify([collection, row.id]);
        locationMap.set(key, domain.id);
        if (targetKeys.has(key)) retain = true;
      }
    }

    if (retain) hydratedDomains.set(domain.id, domain);
  }

  check(highest < Number.MAX_SAFE_INTEGER, 'stamp', 'counter_overflow');
  const stamp = { counter: highest + 1, deviceId: AI_DEVICE_ID };
  const commitId = 'ai-' + crypto.randomBytes(16).toString('hex');

  const changed = new Map();
  const touch = part => {
    if (changed.has(part.id)) return;
    check(part.sync.revision < Number.MAX_SAFE_INTEGER, 'revision', 'counter_overflow');
    part.sync = { ...part.sync, revision: part.sync.revision + 1, writeId: commitId };
    changed.set(part.id, part);
  };

  const selectTargetPartition = async (collection, record, fields) => {
    const isJournal = collection === 'foodEntries';
    const month = isJournal ? record.d.slice(0, 7) : null;
    for (let shard = 0; shard < MAX_SHARDS; shard++) {
      const partitionId = isJournal
        ? journalPartitionId(month, `ai-${shard}`)
        : libraryPartitionId(`ai-${shard}`);
      let part = hydratedDomains.get(partitionId) ?? null;
      if (!part) {
        part = {
          id: partitionId,
          kind: isJournal ? 'journal' : 'library',
          namespace: jsonClone(job.scope.namespace),
          generation: job.scope.generation,
          records: {},
          sync: { revision: 0, writeId: null, edits: [], tombstones: [] },
        };
      }
      const candidate = jsonClone(part);
      candidate.records[collection] ??= [];
      candidate.records[collection].push(jsonClone(record));
      candidate.sync.edits.push({ collection, id: record.id, stamp, fields });
      if (!changed.has(partitionId)) candidate.sync.revision += 1;
      candidate.sync.writeId = commitId;
      try {
        await encodePartition(candidate);
        hydratedDomains.set(partitionId, part);
        return part;
      } catch (error) {
        if (!error.issues?.some(issue => issue.code === 'document_too_large')) throw error;
      }
    }
    throw new NutritionHttpError(507, 'nutrition-capacity', {
      issues: [{ path: 'storage', code: 'ai_shard_limit' }],
    });
  };

  const results = [];

  for (const command of commands) {
    const { collection, id, value } = command;
    const key = JSON.stringify([collection, id]);
    const existingPartId = locationMap.get(key) ?? null;

    if (value === null) {
      if (!existingPartId) {
        throw new NutritionHttpError(404, 'nutrition-not-found');
      }
      const part = hydratedDomains.get(existingPartId);
      touch(part);
      part.records[collection] = (part.records[collection] ?? []).filter(row => row.id !== id);
      part.sync.edits = part.sync.edits.filter(m => m.collection !== collection || m.id !== id);
      part.sync.tombstones.push({ collection, id, stamp });
      locationMap.delete(key);
      tombstonedKeys.add(key);
      results.push({ collection, requestedId: id, actualId: id, movedFromId: null, deleted: true });
      continue;
    }

    if (!existingPartId) {
      if (tombstonedKeys.has(key)) {
        throw new NutritionHttpError(409, 'nutrition-permanently-deleted-id');
      }
      const record = jsonClone(value);
      const fields = buildFieldsMap(record, stamp);
      const targetPart = await selectTargetPartition(collection, record, fields);
      touch(targetPart);
      targetPart.records[collection] ??= [];
      targetPart.records[collection].push(record);
      targetPart.sync.edits.push({ collection, id, stamp, fields });
      locationMap.set(key, targetPart.id);
      results.push({ collection, requestedId: id, actualId: id, movedFromId: null });
      continue;
    }

    const oldPart = hydratedDomains.get(existingPartId);
    const previous = (oldPart.records[collection] ?? []).find(row => row.id === id);
    const previousMarker = oldPart.sync.edits.find(m => m.collection === collection && m.id === id) ?? null;
    const mergedValue = preserveExistingKeys(previous, value);

    const oldMonth = oldPart.kind === 'journal' ? oldPart.id.slice(8, 15) : null;
    const newMonth = collection === 'foodEntries' ? mergedValue.d.slice(0, 7) : null;

    if (collection === 'foodEntries' && oldPart.kind === 'journal' && oldMonth !== newMonth) {
      const actualId = crypto.randomBytes(16).toString('hex');
      const movedRecord = { ...mergedValue, id: actualId };
      assertValid(VALIDATORS.foodEntries(movedRecord, `commands.moved.${actualId}`));

      const newFields = buildFieldsMap(movedRecord, stamp);
      const targetPart = await selectTargetPartition(collection, movedRecord, newFields);

      touch(oldPart);
      oldPart.records[collection] = (oldPart.records[collection] ?? []).filter(row => row.id !== id);
      oldPart.sync.edits = oldPart.sync.edits.filter(m => m.collection !== collection || m.id !== id);
      oldPart.sync.tombstones.push({ collection, id, stamp });
      locationMap.delete(key);
      tombstonedKeys.add(key);

      touch(targetPart);
      targetPart.records[collection] ??= [];
      targetPart.records[collection].push(movedRecord);
      targetPart.sync.edits.push({ collection, id: actualId, stamp, fields: newFields });
      locationMap.set(JSON.stringify([collection, actualId]), targetPart.id);

      results.push({ collection, requestedId: id, actualId, movedFromId: id });
      continue;
    }

    assertValid(VALIDATORS[collection](mergedValue, `commands.updated.${id}`));
    if (canonicalJson(previous) === canonicalJson(mergedValue)) {
      results.push({ collection, requestedId: id, actualId: id, movedFromId: null });
      continue;
    }

    const fields = buildFieldsMap(mergedValue, stamp, previous, previousMarker);
    touch(oldPart);
    oldPart.records[collection] = (oldPart.records[collection] ?? []).filter(row => row.id !== id);
    oldPart.records[collection].push(mergedValue);
    oldPart.sync.edits = oldPart.sync.edits.filter(m => m.collection !== collection || m.id !== id);
    oldPart.sync.edits.push({ collection, id, stamp, fields });
    results.push({ collection, requestedId: id, actualId: id, movedFromId: null });
  }

  if (changed.size === 0) {
    return {
      commitId: state.head?.commitId ?? null,
      head: state.head,
      repeated: true,
      results,
    };
  }

  const encodedWrites = [];
  for (const domain of changed.values()) {
    const encoded = await encodePartition(domain);
    await store.upload(encoded.integrity.digest, encoded);
    encodedWrites.push(encoded);
  }

  const plan = await prepareCommit({
    namespace: job.scope.namespace,
    generation: job.scope.generation,
    commitId,
    baseManifest,
    partitions: encodedWrites,
    pendingOperations: [],
  });

  const published = await store.publish({
    expectedHead: plan.expectedHead,
    manifest: plan.manifest,
    head: plan.head,
  });

  return {
    commitId,
    head: published.head,
    results,
  };
}
