import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { buildDeterministicSessionWorkStateItemId } from '@happier-dev/protocol';

import {
  mergeSessionWorkStateMetadataV1,
  type SessionWorkStateV1,
} from '@/session/workState/sessionWorkStateMetadata';
import type { NormalizedAcpPlanSnapshot } from './types';

const ACP_PLAN_WORK_STATE_SOURCE_FAMILY = 'acp.plan';
const PREFIX_MARKER = '__prefix_marker__';

function sourceFamily(providerId: string): string {
  return `${ACP_PLAN_WORK_STATE_SOURCE_FAMILY}.${providerId}`;
}

function exactVendorRefStablePart(vendorRef: string): string {
  const digest = createHash('sha256')
    .update('happier-acp-plan-item-v1\0', 'utf8')
    .update(vendorRef, 'utf8')
    .digest('base64url');
  return `ref-v1:${digest}`;
}

export function resolveAcpPlanWorkStateItemPrefix(providerId: string): string {
  const markerId = buildDeterministicSessionWorkStateItemId({
    kind: 'todo',
    sourceFamily: sourceFamily(providerId),
    stableParts: [PREFIX_MARKER],
  });
  return markerId.slice(0, -PREFIX_MARKER.length);
}

export function buildAcpPlanWorkState(params: Readonly<{
  snapshot: NormalizedAcpPlanSnapshot;
  updatedAt: number;
}>): SessionWorkStateV1 {
  const items = params.snapshot.items.map((item, index) => ({
    id: buildDeterministicSessionWorkStateItemId({
      kind: 'todo',
      sourceFamily: sourceFamily(params.snapshot.providerId),
      stableParts: [
        item.vendorRef ? exactVendorRefStablePart(item.vendorRef) : `${item.title}|${index}`,
      ],
    }),
    kind: 'todo' as const,
    origin: 'vendor' as const,
    status: item.status,
    title: item.title,
    backendId: params.snapshot.providerId,
    ...(item.vendorRef ? { vendorRef: item.vendorRef } : {}),
    order: index,
    ...(item.priority ? { priority: item.priority } : {}),
    ...(item.phaseId ? { phaseId: item.phaseId } : {}),
    ...(item.phaseName ? { phaseName: item.phaseName } : {}),
    updatedAt: params.updatedAt,
  }));
  return {
    v: 1,
    backendId: params.snapshot.providerId,
    updatedAt: params.updatedAt,
    items,
    primaryItemId: items.find((item) => item.status === 'active')?.id
      ?? items.find((item) => item.status === 'pending')?.id
      ?? null,
  };
}

function hasValidWorkStateTimestamps(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt)) return false;
  if (!Array.isArray(rec.items)) return false;
  return rec.items.every((item) => (
    Boolean(item)
    && typeof item === 'object'
    && !Array.isArray(item)
    && typeof (item as Record<string, unknown>).updatedAt === 'number'
    && Number.isFinite((item as Record<string, unknown>).updatedAt)
  ));
}

function stripWorkStateTimestamps(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const rec = value as Record<string, unknown>;
  const { updatedAt: _rootUpdatedAt, items, ...rest } = rec;
  return {
    ...rest,
    items: Array.isArray(items)
      ? items.map((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
          const { updatedAt: _itemUpdatedAt, ...itemRest } = item as Record<string, unknown>;
          return itemRest;
        })
      : items,
  };
}

export function applyAcpPlanSnapshotToMetadata(params: Readonly<{
  metadata: unknown;
  snapshot: NormalizedAcpPlanSnapshot;
  updatedAt: number;
}>): Record<string, unknown> {
  const merged = mergeSessionWorkStateMetadataV1({
    metadata: params.metadata,
    nextOwned: buildAcpPlanWorkState({ snapshot: params.snapshot, updatedAt: params.updatedAt }),
    ownedItemIdPrefixes: [resolveAcpPlanWorkStateItemPrefix(params.snapshot.providerId)],
  });
  const existingMeta =
    params.metadata && typeof params.metadata === 'object' && !Array.isArray(params.metadata)
      ? (params.metadata as Record<string, unknown>)
      : null;
  if (
    existingMeta
    && hasValidWorkStateTimestamps(existingMeta.sessionWorkStateV1)
    && isDeepStrictEqual(
      stripWorkStateTimestamps(existingMeta.sessionWorkStateV1),
      stripWorkStateTimestamps(merged.sessionWorkStateV1),
    )
  ) {
    return existingMeta;
  }
  return merged;
}
