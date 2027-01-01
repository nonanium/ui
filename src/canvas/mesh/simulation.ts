// Layout settings, ported from Gamma's similarity graph force policy.
export type MeshLayout = {
  gravity: number;
  springStrength: number;
  // Raises the edge score to this power, so weak links loosen faster.
  springExponent: number;
  repulsion: number;
  // Local (mutual) spring length at full similarity, plus spread for uncertainty.
  localLength: number;
  localSpread: number;
  // Connector (backbone/bridge) spring length and spread.
  bridgeLength: number;
  bridgeSpread: number;
  bridgeStrength: number;
  communityStrength: number;
  communityGap: number;
  nodeSpacing: number;
};

export const defaultMeshLayout: MeshLayout = {
  gravity: 1,
  springStrength: 1,
  springExponent: 1,
  repulsion: 95,
  localLength: 35,
  localSpread: 110,
  bridgeLength: 220,
  bridgeSpread: 120,
  bridgeStrength: 0.08,
  communityStrength: 0.06,
  communityGap: 100,
  nodeSpacing: 32,
};

export function validMeshLayout(layout: MeshLayout) {
  return (
    layout.bridgeLength > layout.localLength &&
    layout.bridgeLength + layout.bridgeSpread >
      layout.localLength + layout.localSpread
  );
}

export type MeshEdgeData = {
  // 0..1; shortens the spring and thickens the line. Defaults to 0.5.
  similarity?: number;
  // 0..1 spring score; defaults to similarity.
  ranking?: number;
  // 0..1 evidence coverage; below 0.55 the edge draws as weak.
  coverage?: number;
  // "closest" hangs a lone source just outside the community of its target, like a hair.
  kind?: "mutual" | "backbone" | "closest";
  // Drawn, but ignored by the layout.
  learned?: boolean;
  // False keeps the edge drawn and in its community, without the layout pulling its ends together.
  pull?: boolean;
  // False keeps the edge in the layout without drawing it.
  shown?: boolean;
  // 0..1 drawn line weight; defaults to similarity.
  weight?: number;
};

export type MeshLink = {
  source: string;
  target: string;
  data?: MeshEdgeData;
};

const unit = (value: number | undefined, fallback: number) =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value!)) : fallback;
export const meshSimilarity = (data?: MeshEdgeData) =>
  unit(data?.similarity, 0.5);
export const meshRanking = (data?: MeshEdgeData) =>
  unit(data?.ranking, meshSimilarity(data));

export const meshPulls = (data?: MeshEdgeData) =>
  !data?.learned && data?.pull !== false;

export const meshWeight = (data?: MeshEdgeData) =>
  unit(data?.weight, meshSimilarity(data));

export const isMeshConnector = (
  data: MeshEdgeData | undefined,
  betweenGroups: boolean,
) => data?.kind === "backbone" || data?.kind === "closest" || betweenGroups;

export function meshLinkDistance(
  data: MeshEdgeData | undefined,
  layout: MeshLayout,
  bridge: boolean,
) {
  const uncertainty = 1 - meshSimilarity(data);
  return bridge
    ? layout.bridgeLength + uncertainty * layout.bridgeSpread
    : layout.localLength + uncertainty * layout.localSpread;
}

export function meshLinkStrength(
  data: MeshEdgeData | undefined,
  layout: MeshLayout,
  connector: boolean,
  bridge: boolean,
) {
  if (data?.pull === false) return 0;
  // A connector that is a node's only tether keeps a strength floor.
  const score =
    connector && !bridge ? Math.max(meshRanking(data), 0.5) : meshRanking(data);
  if (score === 0) return 0;
  return (
    0.28 *
    layout.springStrength *
    score ** layout.springExponent *
    (bridge ? layout.bridgeStrength : 1)
  );
}

export const meshRadius = (degree: number) =>
  5 + Math.min(Math.sqrt(degree) * 1.4, 6);

export function meshHash(value: string) {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return Math.abs(hash);
}
