import { imageTypes, maxImageBytes, maxImages } from '../../src/turn-images.ts';

import { validFileName } from '../../src/turn-files.ts';
export type Photo = { name?: string; mimeType: typeof imageTypes[number]; data: string; size: number; preview: string };

export function checkPhotos(current: Photo[], files: File[]) {
  if (current.length + files.length > maxImages) return `一次最多发送 ${maxImages} 张图片`;
  const total = [...current, ...files].reduce((sum, file) => sum + file.size, 0);
  if (total > maxImageBytes) return `图片合计不能超过 ${maxImageBytes / 1024 / 1024} MiB`;
  if (files.some(file => !imageTypes.some(type => type === file.type))) return '请选择 PNG、JPEG、WebP 或 GIF 图片';
  if (files.some(file => !file.size)) return '图片文件为空，请重新选择';
}

export async function readAttachment(file: File): Promise<Attachment> {
  const mimeType = imageTypes.find(type => type === file.type);
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reader.onabort = reject;
    reader.readAsDataURL(file);
  });
  if (!mimeType) return { name: file.name, size: file.size, data: url.slice(url.indexOf(',') + 1), local: file };
  const image = new Image();
  image.src = url;
  await image.decode();
  // Keep only small local previews in the live transcript. Send the original bytes.
  const scale = Math.min(1, 480 / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Cannot preview image');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { name: file.name, mimeType, data: url.slice(url.indexOf(',') + 1), size: file.size, preview: canvas.toDataURL() };
}

export function turnPhotos(photos: Photo[]) {
  return photos.length ? { images: photos.map(({ mimeType, data, name }) => ({ mimeType, data, ...(name && { name }) })) } : {};
}

type DocumentFile = { name: string; size: number; data: string; local: File };
export type Attachment = Photo | DocumentFile;
export const isPhoto = (file: Attachment): file is Photo => 'preview' in file;

export function checkAttachments(current: Attachment[], files: File[]) {
  const all = [...current, ...files];
  if (all.length > maxImages) return `一次最多添加 ${maxImages} 个附件`;
  if (all.reduce((total, item) => total + item.size, 0) > maxImageBytes) return '图片与文件合计不能超过 20 MiB';
  if (files.some(file => !file.size)) return '不能添加空文件';
  if (files.some(file => !validFileName(file.name))) return '请检查文件名是否过长或包含特殊字符';
  return checkPhotos([], files.filter(file => file.type.startsWith('image/') && file.type !== 'image/svg+xml'));
}

export function pastedFile(text: string, existing: Attachment[], room: number) {
  if (!text || (text.length < 2000 && text.length <= room && text.split(/\r\n?|\n/, 50).length < 50)) return;
  const names = new Set(existing.filter(file => 'name' in file).map(file => file.name));
  let index = 1;
  let name = '粘贴的文本.txt';
  while (names.has(name)) name = `粘贴的文本 (${++index}).txt`;
  return new File([text], name, { type: 'text/plain' });
}

export function turnAttachments(items: Attachment[]) {
  const files = items.filter(file => 'local' in file).map(({ name, data }) => ({ name, data }));
  return { ...turnPhotos(items.filter(isPhoto)), ...(files.length && { files }) };
}
