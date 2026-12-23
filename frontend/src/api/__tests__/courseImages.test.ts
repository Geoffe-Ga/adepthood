/** A course picture arrives through the session as an address an image can draw. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ApiError, course } from '../index';

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const IMAGE_ID = '0123456789abcdef';
const DATA_URL = 'data:image/png;base64,AAAA';

/** Stands in for the platform reader, which Node does not have. */
class FakeReader {
  static fails = false;
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(blob: { type: string }): void {
    if (FakeReader.fails) {
      this.onerror?.();
      return;
    }
    this.result = `data:${blob.type};base64,AAAA`;
    this.onload?.();
  }
}

const host = globalThis as unknown as { FileReader: unknown; fetch: unknown };
const previous = { FileReader: host.FileReader, fetch: host.fetch };
const mockFetch = jest.fn<(_url: string, _init: RequestInit) => Promise<unknown>>();

beforeEach(() => {
  FakeReader.fails = false;
  host.FileReader = FakeReader;
  host.fetch = mockFetch;
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    blob: () => Promise.resolve({ type: 'image/png' }),
  });
});

afterEach(() => {
  Object.assign(host, previous);
});

describe('course pictures', () => {
  it.each<[string, () => Promise<string>, string]>([
    ['a chapter', () => course.contentImage(7, IMAGE_ID, 't'), '/course/content/7'],
    [
      'a resource',
      () => course.siteResourceImage('about', IMAGE_ID, 't'),
      '/course/site-resources/about',
    ],
    ['an introduction', () => course.stageIntroImage(2, IMAGE_ID, 't'), '/course/stages/2/intro'],
  ])('of %s carry the session and come back as an address', async (_name, fetchImage, page) => {
    await expect(fetchImage()).resolves.toBe(DATA_URL);

    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe(`http://test${page}/images/${IMAGE_ID}`);
    expect(JSON.stringify(init?.headers)).toContain('Bearer t');
  });

  it('fail as a network fault when the bytes cannot be read', async () => {
    FakeReader.fails = true;

    await expect(course.contentImage(7, IMAGE_ID, 't')).rejects.toBeInstanceOf(ApiError);
  });
});
