/**
 * Batch 1b of the 10 November review (4 December 2026):
 *  - M3: the line beside a photo is read at the offer_words door, before the
 *    picture is screened, and a refusal stops the photo;
 *  - M4: a detail's name is capped at 40 characters, every detail is read
 *    whatever its value (screening.test.ts), and the screen's caps clear a
 *    posting or list item filled to every limit;
 *  - L7: a photo that decodes past fifty million pixels is refused;
 *  - L9: a quarantine copy that fails keeps the original from the sweep
 *    (intake/photoModeration.test.ts).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { PHOTO_MAX_PIXELS, reencodeWithoutMetadata } from '../../src/domain/channelPhoto.js';
import { ATTRIBUTE_KEY_MAX } from '../../src/domain/cards.js';
import { SCREEN_BATCH_ITEM_CHARS, SCREEN_CARD_CHARS } from '../../src/intake/checks/modelScreen.js';

const read = (f: string) => readFileSync(join(__dirname, '..', '..', f), 'utf8');

describe('M3: the line beside a photo is read as a message is', () => {
  const src = read('src/domain/channelPhoto.ts');
  const fn = src.slice(src.indexOf('export async function markPhotoSent'));
  it('goes through the offer_words door with the caption as its text', () => {
    expect(fn).toMatch(/door: 'offer_words',[\s\S]{0,300}text: caption,/);
  });
  it('is read before the picture, and a refusal stops it', () => {
    expect(fn.indexOf("door: 'offer_words'")).toBeLessThan(fn.indexOf("door: 'photo'"));
    expect(fn).toMatch(/if \(said\.outcome === 'refuse'\) \{[\s\S]{0,400}throw validation/);
  });
});

describe('M4: names are short and the screen reads the whole of a full posting', () => {
  it('a detail name stops at 40, on publish and on amend', () => {
    expect(ATTRIBUTE_KEY_MAX).toBe(40);
    expect(read('src/domain/cards.ts').match(/assertAttributeKeysShort\((card|next)\.attributes\)/g)).toHaveLength(2);
  });
  it('the caps clear a posting and a list item filled to every limit', () => {
    expect(SCREEN_CARD_CHARS).toBeGreaterThan(6650);
    expect(SCREEN_BATCH_ITEM_CHARS).toBeGreaterThan(1050);
  });
});

describe('L7: a photo past fifty million pixels is refused', () => {
  it('both decodes carry the limit', () => {
    expect(read('src/domain/channelPhoto.ts').match(/limitInputPixels: PHOTO_MAX_PIXELS/g)).toHaveLength(2);
  });
  it('a small file that decodes to too many pixels never decodes', async () => {
    const side = Math.ceil(Math.sqrt(PHOTO_MAX_PIXELS)) + 1;
    const png = await sharp({ create: { width: side, height: side, channels: 3, background: '#808080' } })
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect(png.length).toBeLessThan(2_000_000);
    await expect(reencodeWithoutMetadata(png, 'png')).rejects.toMatchObject({ validation: true });
  }, 30_000);
  it('an ordinary photo still goes', async () => {
    const jpg = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#336699' } }).jpeg().toBuffer();
    const out = await reencodeWithoutMetadata(jpg, 'jpeg');
    expect((await sharp(out).metadata()).width).toBe(640);
  });
});
