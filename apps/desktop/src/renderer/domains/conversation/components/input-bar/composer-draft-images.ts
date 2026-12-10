import { toVettaFileUrl } from "@shared/lib/utils";
import type { PluginAiImageMimeType, PluginComposerDraftImage } from "@vetta-org/plugin-sdk";

export const MAX_COMPOSER_DRAFT_IMAGES = 10;
const MAX_IMAGE_EDGE_PX = 2048;
const REENCODE_THRESHOLD_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BASE64_LENGTH = 14_000_000;
const MAX_TOTAL_BASE64_LENGTH = 28_000_000;

const SUPPORTED_IMAGE_MIME_TYPES = new Set<PluginAiImageMimeType>([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

const EXT_TO_MIME: Readonly<Record<string, PluginAiImageMimeType>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

export type ComposerDraftImageSource =
	| { readonly kind: "path"; readonly path: string; readonly name?: string }
	| { readonly kind: "inline"; readonly data: string; readonly mimeType: string; readonly name?: string };

function normalizeMimeType(raw?: string, path?: string): PluginAiImageMimeType | null {
	if (raw) {
		const cleaned = raw.split(";")[0]?.trim().toLowerCase();
		const mapped = cleaned === "image/jpg" ? "image/jpeg" : cleaned;
		if (mapped && SUPPORTED_IMAGE_MIME_TYPES.has(mapped as PluginAiImageMimeType)) {
			return mapped as PluginAiImageMimeType;
		}
	}
	if (path) {
		const dot = path.lastIndexOf(".");
		if (dot >= 0) {
			const ext = path.slice(dot).toLowerCase();
			if (ext in EXT_TO_MIME) return EXT_TO_MIME[ext] ?? null;
		}
	}
	return null;
}

function stripBase64Payload(raw: string): string {
	const trimmed = raw.trim();
	const prefixEnd = trimmed.startsWith("data:") ? trimmed.indexOf(",") : -1;
	const payload = prefixEnd >= 0 ? trimmed.slice(prefixEnd + 1) : trimmed;
	return payload.replace(/\s+/g, "");
}

function blobToBase64(blob: Blob): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(new Error("Composer draft image could not be read"));
		reader.onload = () => {
			if (typeof reader.result !== "string") {
				reject(new Error("Invalid composer draft image payload"));
				return;
			}
			resolve(stripBase64Payload(reader.result));
		};
		reader.readAsDataURL(blob);
	});
}

async function reencodeImageBlob(
	blob: Blob,
	preferredMime: PluginAiImageMimeType | null,
): Promise<{ data: string; mimeType: PluginAiImageMimeType } | null> {
	if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
		return null;
	}
	let bitmap: ImageBitmap | null = null;
	try {
		bitmap = await createImageBitmap(blob);
		const longestEdge = Math.max(bitmap.width, bitmap.height);
		const scale = longestEdge > MAX_IMAGE_EDGE_PX ? MAX_IMAGE_EDGE_PX / longestEdge : 1;
		const width = Math.max(1, Math.round(bitmap.width * scale));
		const height = Math.max(1, Math.round(bitmap.height * scale));
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.drawImage(bitmap, 0, 0, width, height);
		const targetMime: PluginAiImageMimeType =
			blob.size > REENCODE_THRESHOLD_BYTES || preferredMime === "image/jpeg" ? "image/jpeg" : "image/png";
		const dataUrl =
			targetMime === "image/jpeg" ? canvas.toDataURL("image/jpeg", 0.85) : canvas.toDataURL("image/png");
		const data = stripBase64Payload(dataUrl);
		if (!data) return null;
		return { data, mimeType: targetMime };
	} catch {
		return null;
	} finally {
		bitmap?.close();
	}
}

async function loadPathImage(path: string, name?: string): Promise<PluginComposerDraftImage | null> {
	try {
		const response = await fetch(toVettaFileUrl(path));
		if (!response.ok) {
			console.warn(`[composer-draft-images] Failed to read image (${response.status}): ${path}`);
			return null;
		}
		const blob = await response.blob();
		const mimeType = normalizeMimeType(blob.type, path);

		// 超大截图或非白名单格式（如 bmp/tiff/heic）优先经 canvas 缩放/转码；保留动图 gif 原字节。
		if (mimeType === null || (mimeType !== "image/gif" && blob.size > REENCODE_THRESHOLD_BYTES)) {
			const encoded = await reencodeImageBlob(blob, mimeType);
			if (encoded) {
				return {
					data: encoded.data,
					mimeType: encoded.mimeType,
					...(name ? { name } : {}),
					path,
				};
			}
		}

		if (!mimeType) {
			console.warn(`[composer-draft-images] Unsupported image format: ${path}`);
			return null;
		}
		const data = await blobToBase64(blob);
		if (!data) return null;
		return {
			data,
			mimeType,
			...(name ? { name } : {}),
			path,
		};
	} catch (error) {
		console.warn(`[composer-draft-images] Failed to load image: ${path}`, error);
		return null;
	}
}

/**
 * 把输入框收集到的图片源（路径或内存 base64）统一读取、去重并规整成插件可直接交给
 * `ctx.ai` 的 `PluginComposerDraftImage[]`。单张失败或超限时记警告并跳过，不阻断其余图片。
 */
export async function loadComposerDraftImages(
	sources: readonly ComposerDraftImageSource[],
): Promise<readonly PluginComposerDraftImage[]> {
	const results: PluginComposerDraftImage[] = [];
	const seenPaths = new Set<string>();
	let totalBase64Length = 0;

	for (const source of sources) {
		if (results.length >= MAX_COMPOSER_DRAFT_IMAGES) break;

		let loaded: PluginComposerDraftImage | null = null;
		if (source.kind === "path") {
			const normalizedPath = source.path.replace(/\\/g, "/");
			if (seenPaths.has(normalizedPath)) continue;
			seenPaths.add(normalizedPath);
			loaded = await loadPathImage(source.path, source.name);
		} else {
			const mimeType = normalizeMimeType(source.mimeType, source.name);
			const data = stripBase64Payload(source.data);
			if (!mimeType || !data) {
				console.warn(`[composer-draft-images] Skipping invalid inline image: ${source.name ?? "unnamed"}`);
				continue;
			}
			loaded = {
				data,
				mimeType,
				...(source.name ? { name: source.name } : {}),
			};
		}

		if (!loaded) continue;
		if (loaded.data.length > MAX_IMAGE_BASE64_LENGTH) {
			console.warn(`[composer-draft-images] Skipping oversized image: ${loaded.name ?? loaded.path ?? "unnamed"}`);
			continue;
		}
		if (totalBase64Length + loaded.data.length > MAX_TOTAL_BASE64_LENGTH) {
			console.warn("[composer-draft-images] Reached total image payload budget; skipping remaining images");
			break;
		}
		totalBase64Length += loaded.data.length;
		results.push(loaded);
	}

	return results;
}
