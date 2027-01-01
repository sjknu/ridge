// The product name. Everything user-visible reads it from here (plus the "name" and "bin" entries in package.json).
export const PRODUCT = {
  name: "ridge",
  envPrefix: "RIDGE",
  version: "0.1.0",
  author: "Sven Jesper Knudsen",
  authorTitle: "Recovering Statistician",
} as const;

export function envName(suffix: string): string {
  return `${PRODUCT.envPrefix}_${suffix}`;
}
