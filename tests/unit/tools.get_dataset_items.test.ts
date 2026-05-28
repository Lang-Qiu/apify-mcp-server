import { describe, expect, it, vi } from 'vitest';

import { HelperTools } from '../../src/const.js';
import {
    buildDatasetItemsSizeHint,
    extractDotPrefixes,
    getDatasetItems,
} from '../../src/tools/common/get_dataset_items.js';
import type { HelperTool, InternalToolArgs } from '../../src/types.js';
import { expectSoftFailInvalidInput, stubToolCallContext, type TextToolResult } from './helpers/tool_context.js';

describe('extractDotPrefixes', () => {
    it('returns empty list when no fields contain a dot', () => {
        expect(extractDotPrefixes(['title', 'url'])).toEqual([]);
    });

    it('extracts unique top-level prefixes from dot-notation fields', () => {
        expect(extractDotPrefixes(['metadata.url', 'crawl.statusCode', 'title'])).toEqual(['metadata', 'crawl']);
    });

    it('deduplicates repeated prefixes', () => {
        expect(extractDotPrefixes(['metadata.url', 'metadata.title'])).toEqual(['metadata']);
    });

    it('handles mixed deep and shallow paths', () => {
        expect(extractDotPrefixes(['a.b.c', 'a.x', 'd'])).toEqual(['a']);
    });

    it('returns empty list for empty input', () => {
        expect(extractDotPrefixes([])).toEqual([]);
    });

    it('skips fields with leading dot (no top-level prefix)', () => {
        expect(extractDotPrefixes(['.a', '.b.c'])).toEqual([]);
    });

    it('extracts the prefix from fields with a trailing dot', () => {
        expect(extractDotPrefixes(['a.', 'b.c'])).toEqual(['a', 'b']);
    });
});

describe('buildDatasetItemsSizeHint', () => {
    it('returns empty string for an empty page', () => {
        expect(buildDatasetItemsSizeHint(0, 0, 0)).toBe('');
    });

    it('returns empty string when the projected size is small', () => {
        expect(buildDatasetItemsSizeHint(50, 1, 1)).toBe('');
    });

    it('extrapolates full-dataset size and steers to fields/offset when a page undersamples a big dataset', () => {
        const hint = buildDatasetItemsSizeHint(6000, 2, 100);
        expect(hint).toContain('Returned 2 of 100 items');
        expect(hint).toContain('Full dataset (100 items)');
        expect(hint).toContain('narrow with fields= or page with offset');
    });

    it('warns to narrow when the whole returned page is already large', () => {
        const hint = buildDatasetItemsSizeHint(80000, 4, 4);
        expect(hint).toContain('Returned 4 of 4 items');
        expect(hint).toContain('omit large fields');
    });

    it('clamps a lagging total below the returned page count instead of "N of fewer"', () => {
        // Apify total is eventually consistent and can momentarily read below the page we fetched.
        const hint = buildDatasetItemsSizeHint(80000, 20, 5);
        expect(hint).toContain('Returned 20 of 20 items');
        expect(hint).not.toContain('of 5');
    });
});

const MOCK_ITEMS = [{ first_number: 3, second_number: 4, sum: 7 }];

function stubApifyClient(
    listItems: (...args: unknown[]) => unknown = async () => ({ items: MOCK_ITEMS, total: 1 }),
): InternalToolArgs['apifyClient'] {
    return {
        dataset: (_id: string) => ({ listItems }),
    } as unknown as InternalToolArgs['apifyClient'];
}

describe('get-dataset-items', () => {
    it('has the expected tool name', () => {
        expect(getDatasetItems.name).toBe(HelperTools.DATASET_GET_ITEMS);
    });

    it('returns dataset items in structuredContent on happy path', async () => {
        const result = await (getDatasetItems as HelperTool).call(
            stubToolCallContext({ datasetId: 'ds-1' }, stubApifyClient()),
        );
        const { structuredContent } = result as { structuredContent: Record<string, unknown> };

        expect(structuredContent.datasetId).toBe('ds-1');
        expect(structuredContent.itemCount).toBe(MOCK_ITEMS.length);
    });

    it('defaults `limit` to 20 when caller omits it', async () => {
        const result = await (getDatasetItems as HelperTool).call(
            stubToolCallContext({ datasetId: 'ds-1' }, stubApifyClient()),
        );
        const { structuredContent } = result as { structuredContent: Record<string, unknown> };

        expect(structuredContent).toHaveProperty('limit', 20);
    });

    it('echoes the caller-provided `limit` in structuredContent', async () => {
        const result = await (getDatasetItems as HelperTool).call(
            stubToolCallContext({ datasetId: 'ds-1', limit: 10 }, stubApifyClient()),
        );
        const { structuredContent } = result as { structuredContent: Record<string, unknown> };

        expect(structuredContent).toHaveProperty('limit', 10);
    });

    it('returns isError with a not-found message when listItems returns no response', async () => {
        const result = await (getDatasetItems as HelperTool).call(
            stubToolCallContext(
                { datasetId: 'missing' },
                stubApifyClient(async () => null),
            ),
        );
        const { content } = result as TextToolResult;

        expectSoftFailInvalidInput(result);
        expect(content[0].text).toContain("Dataset 'missing' not found");
    });

    it('auto-derives flatten from dot-notation in fields', async () => {
        const listItemsSpy = vi.fn().mockResolvedValue({ items: [], total: 0 });

        await (getDatasetItems as HelperTool).call(
            stubToolCallContext(
                {
                    datasetId: 'ds-1',
                    fields: 'metadata.url,crawl.statusCode',
                },
                stubApifyClient(listItemsSpy),
            ),
        );

        expect(listItemsSpy).toHaveBeenCalledWith(expect.objectContaining({ flatten: ['metadata', 'crawl'] }));
    });

    it('rejects empty datasetId via ajv validation', () => {
        const tool = getDatasetItems as HelperTool;
        expect(tool.ajvValidate({ datasetId: '' })).toBe(false);
        expect(tool.ajvValidate({ datasetId: 'ds-1' })).toBe(true);
    });

    it('appends a size hint to the text when the dataset is large', async () => {
        const bigItems = Array.from({ length: 5 }, () => ({ text: 'x'.repeat(20000) }));
        const result = await (getDatasetItems as HelperTool).call(
            stubToolCallContext(
                { datasetId: 'ds-1' },
                stubApifyClient(async () => ({ items: bigItems, total: 500 })),
            ),
        );
        const { content } = result as TextToolResult;

        expect(content[0].text).toContain('Full dataset (500 items)');
        expect(content[0].text).toContain('narrow with fields=');
    });

    it('omits the size hint on small results', async () => {
        const result = await (getDatasetItems as HelperTool).call(
            stubToolCallContext({ datasetId: 'ds-1' }, stubApifyClient()),
        );
        const { content } = result as TextToolResult;

        expect(content[0].text).not.toContain('Returned');
    });
});
