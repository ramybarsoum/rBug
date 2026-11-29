const MAX_SIDE = 1600;
const MAX_BYTES = 3 * 1024 * 1024;

function pngFile(blob: Blob | null, filename: string): File {
  if (!blob) throw new Error('Could not create screenshot.');
  if (blob.size > MAX_BYTES) throw new Error('Screenshot exceeds 3 MiB.');
  return new File([blob], filename, { type: 'image/png' });
}

export async function captureScreenshot(): Promise<File> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const { toBlob } = await import('html-to-image');
  const root = document.documentElement;
  const { innerWidth, innerHeight, scrollX, scrollY } = window;
  const { width, height } = getComputedStyle(root);
  const blob = await toBlob(root, {
    width: innerWidth,
    height: innerHeight,
    pixelRatio: Math.min(1, MAX_SIDE / Math.max(innerWidth, innerHeight)),
    skipFonts: true,
    style: { width, height, transform: `translate(${-scrollX}px, ${-scrollY}px)` },
    filter: (node) =>
      !(node instanceof Element && node.matches('[data-rbug-overlay], [data-bug-app-overlay], input[type="password"]')),
  });
  return pngFile(blob, 'bug-screenshot.png');
}

export async function normalizeImage(file: File): Promise<File> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Choose a PNG, JPEG or WebP screenshot.');
  }

  const image = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare screenshot.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  } finally {
    image.close();
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  const filename = file.name.replace(/\.[^.]*$/, '').slice(0, 116);
  return pngFile(blob, `${filename || 'screenshot'}.png`);
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = reader.result as string;
      resolve(data.slice(data.indexOf(',') + 1));
    };
    reader.onerror = reader.onabort = () => reject(new Error('Could not read screenshot.'));
    reader.readAsDataURL(file);
  });
}
