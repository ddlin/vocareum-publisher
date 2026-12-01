/**
 * Per-part workspace layout: which directory set a part really has, and how
 * that was established. Does no I/O; the root lister is injected.
 */
import { sanitizeLogString } from '../api/client';
import {
  CONTAINER_DIRECTORIES, DEFAULT_PART_DIRECTORIES, ELITE_DIRECTORIES, resolveArchitecture,
  type DirectoryType,
} from '../types/config';
import {
  classifyCourseRoot, ROOT_LISTING_FAILED, type RootEvidence, type RootListing,
} from './course-architecture';
import type { LayoutSource } from './provenance';
import type { EventSink } from './services/event-sink';
import { warnEvent } from './diagnostics';

export type { LayoutSource };

export interface PartLayout {
  source: LayoutSource;
  architecture: 'elite' | 'container';
  defaultDirectories: DirectoryType[];
  /** Only for `unproven`; already sanitized. */
  reason?: string;
}

/** Directories Vocareum really lists under an Elite `/resource` (no `docs`). */
export const ELITE_LAYOUT_DIRECTORIES: DirectoryType[] = ['asnlib', 'lib', 'scripts', 'startercode'];

/** The directories a proven layout of this architecture holds. */
export function layoutDirectories(arch: 'elite' | 'container'): DirectoryType[] {
  return arch === 'elite' ? ELITE_LAYOUT_DIRECTORIES : CONTAINER_DIRECTORIES;
}

/** An absent directory is empty only on a proven layout that contains it. */
export function absentCountsAsEmpty(layout: PartLayout, dir: DirectoryType): boolean {
  return layout.source === 'part' && layoutDirectories(layout.architecture).includes(dir);
}

export type PartRootLister = (assignmentId: string, partId: string) => Promise<RootListing>;

export interface PartLayoutResolver {
  /** Memoized by part ID (the in-flight promise, so concurrent calls share one listing). */
  rootEvidence(assignmentId: string, partId: string, label: string): Promise<RootEvidence>;
  resolve(input: {
    configArchitecture?: 'elite' | 'container';
    labtype?: string | null;
    assignmentId?: string | null;
    partId?: string | null;
    label: string;
  }): Promise<PartLayout>;
  /** Unproven results from resolves that listed, deduplicated by label. */
  unproven(): Array<{ label: string; reason: string }>;
}

/** Creates a resolver over an injected root lister. */
export function createPartLayoutResolver(list: PartRootLister): PartLayoutResolver {
  const evidence = new Map<string, Promise<RootEvidence>>();
  const unproven = new Map<string, string>();

  const rootEvidence = (assignmentId: string, partId: string, label: string): Promise<RootEvidence> => {
    const cached = evidence.get(partId);
    if (cached) { return cached; }
    const p = (async (): Promise<RootEvidence> => {
      try {
        const { rawPages, complete } = await list(assignmentId, partId);
        return classifyCourseRoot(rawPages, complete);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          kind: 'unknown',
          detail: `${ROOT_LISTING_FAILED} (listed through the part at \`${label}\`): ${sanitizeLogString(message)}`,
        };
      }
    })();
    evidence.set(partId, p);
    return p;
  };

  const guess = (labtype: string | null | undefined): Pick<PartLayout, 'architecture' | 'defaultDirectories'> => {
    const resolved = resolveArchitecture(undefined, labtype);
    if (resolved === 'elite') { return { architecture: 'elite', defaultDirectories: ELITE_DIRECTORIES }; }
    if (resolved === 'container') { return { architecture: 'container', defaultDirectories: CONTAINER_DIRECTORIES }; }
    return { architecture: 'container', defaultDirectories: DEFAULT_PART_DIRECTORIES };
  };

  return {
    rootEvidence,
    async resolve(input): Promise<PartLayout> {
      if (input.configArchitecture !== undefined) {
        return {
          source: 'config',
          architecture: input.configArchitecture,
          defaultDirectories: input.configArchitecture === 'elite' ? ELITE_DIRECTORIES : CONTAINER_DIRECTORIES,
        };
      }
      if (!input.assignmentId || !input.partId) {
        return { source: 'unproven', ...guess(input.labtype), reason: 'the part does not exist yet' };
      }
      const ev = await rootEvidence(input.assignmentId, input.partId, input.label);
      if (ev.kind === 'elite' || ev.kind === 'container') {
        return { source: 'part', architecture: ev.kind, defaultDirectories: layoutDirectories(ev.kind) };
      }
      unproven.set(input.label, ev.detail);
      return { source: 'unproven', ...guess(input.labtype), reason: ev.detail };
    },
    unproven: () => [...unproven].map(([label, reason]) => ({ label, reason })),
  };
}

/** Emits at most one `layout_unproven` warning; call once at the end of planning or inspection. */
export function emitLayoutUnproven(events: EventSink, resolver: PartLayoutResolver): void {
  const parts = resolver.unproven();
  if (parts.length === 0) { return; }
  const list = parts.map((p) => `${p.label} (${p.reason})`).join('; ');
  events.emit(warnEvent(
    `vocgit could not confirm the workspace layout of ${parts.length} part(s); their paths are guessed from the labtype and nothing is trusted because of them: ${list}`,
    { code: 'layout_unproven', data: { parts: parts.map((p) => ({ path: p.label, reason: p.reason })) } },
  ));
}
