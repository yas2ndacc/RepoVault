/** Video metadata + poster frame. Needs a <video> element, so it runs on the main thread. */
export async function videoPoster(
  file: Blob,
): Promise<{ bitmap: ImageBitmap; width: number; height: number; durationSec: number } | null> {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'metadata';
  video.playsInline = true;
  try {
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('cannot decode video'));
      setTimeout(() => reject(new Error('timeout')), 15_000);
    });
    const durationSec = Number.isFinite(video.duration) ? video.duration : 0;
    // SPEC §5.4: a frame at min(1 s, 10% of duration).
    video.currentTime = Math.min(1, durationSec * 0.1);
    await new Promise<void>((resolve, reject) => {
      video.onseeked = () => resolve();
      setTimeout(() => reject(new Error('timeout')), 15_000);
    });
    const bitmap = await createImageBitmap(video);
    return { bitmap, width: video.videoWidth, height: video.videoHeight, durationSec };
  } catch {
    return null;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
