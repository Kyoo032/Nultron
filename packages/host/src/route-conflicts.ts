export type RouteEntry = {
  readonly method: string;
  readonly path: string;
};

export type RouteConflict = {
  readonly kind: "duplicate" | "shadowed";
  readonly route: RouteEntry;
  readonly by: RouteEntry;
  readonly message: string;
};

function segmentsOf(path: string): string[] {
  return path.split("/").filter(Boolean);
}

function isParam(segment: string): boolean {
  return segment.startsWith(":");
}

/**
 * Checks a first-match route table for:
 * - duplicate routes (same HTTP method and identical literal/parameter segment shape), and
 * - unreachable routes shadowed by an earlier broader parameterized route (both literal and
 *   more-specific parameterized routes).
 */
export function findRouteConflicts(routes: readonly RouteEntry[]): RouteConflict[] {
  const conflicts: RouteConflict[] = [];
  const parsed = routes.map((route) => ({
    route,
    method: route.method.toUpperCase(),
    segments: segmentsOf(route.path),
  }));

  for (let i = 0; i < parsed.length; i++) {
    const earlier = parsed[i];
    for (let j = i + 1; j < parsed.length; j++) {
      const later = parsed[j];
      if (earlier.method !== later.method || earlier.segments.length !== later.segments.length) {
        continue;
      }
      const sameShape = earlier.segments.every(
        (seg, index) => (isParam(seg) && isParam(later.segments[index])) || seg === later.segments[index],
      );
      if (sameShape) {
        conflicts.push({
          kind: "duplicate",
          route: later.route,
          by: earlier.route,
          message: `Duplicate route ${later.method} ${later.route.path} (already registered as ${earlier.method} ${earlier.route.path})`,
        });
        continue;
      }
      const shadows = earlier.segments.every((seg, index) => isParam(seg) || seg === later.segments[index]);
      if (shadows) {
        conflicts.push({
          kind: "shadowed",
          route: later.route,
          by: earlier.route,
          message: `Unreachable route ${later.method} ${later.route.path} shadowed by earlier ${earlier.method} ${earlier.route.path}; register the more specific route first`,
        });
      }
    }
  }

  return conflicts;
}

export function assertNoRouteConflicts(routes: readonly RouteEntry[], tableName = "router"): void {
  const conflicts = findRouteConflicts(routes);
  if (conflicts.length > 0) {
    throw new Error(`${tableName} has route conflict(s):\n${conflicts.map((c) => `- ${c.message}`).join("\n")}`);
  }
}
