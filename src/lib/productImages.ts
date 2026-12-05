export const PRODUCT_IMAGES: Record<string, string> = {};

export function getProductImageUrl(imageKey?: string): string | undefined {
  if (!imageKey) return undefined;
  const trimmed = imageKey.trim();
  if (!trimmed) return undefined;
  if (PRODUCT_IMAGES[trimmed]) return PRODUCT_IMAGES[trimmed];
  if (/^(https?:\/\/|data:image\/)/i.test(trimmed)) return trimmed;
  return undefined;
}
