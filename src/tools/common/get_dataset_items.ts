import dedent from 'dedent';
import { z } from 'zod';

import { DATASET_SIZE_HINT_BYTES, FAILURE_CATEGORY, HelperTools, NARROW_OUTPUT_HINT, TOOL_STATUS } from '../../const.js';
import type { InternalToolArgs, ToolEntry, ToolInputSchema } from '../../types.js';
import { TOOL_TYPE } from '../../types.js';
import { compileSchema } from '../../utils/ajv.js';
import { formatBytes, parseCommaSeparatedList } from '../../utils/generic.js';
import { buildMCPResponse } from '../../utils/mcp.js';
import { datasetItemsOutputSchema } from '../structured_output_schemas.js';

const DEFAULT_DATASET_ITEMS_LIMIT = 20;

/**
 * Advisory size hint appended to the items output. Items can be large (e.g. full page text/HTML),
 * so item count alone is not a size proxy. We don't truncate — instead we take the bytes of the
 * page the caller already serialized, extrapolate to the full dataset, and tell the caller how to
 * narrow if it's large. Returns '' when the projected size is below DATASET_SIZE_HINT_BYTES.
 *
 * `returnedBytes` is passed in (not re-serialized here) so the caller serializes the page only once.
 */
export function buildDatasetItemsSizeHint(
    returnedBytes: number,
    returnedCount: number,
    total: number | undefined,
): string {
    if (returnedCount === 0) return '';
    // `total` is eventually consistent and can momentarily read below the page we just fetched
    // (see resolveItemCountWithLagFallback); clamp so the count never falls under what we returned.
    const totalCount = Math.max(total ?? returnedCount, returnedCount);
    const isPartial = totalCount > returnedCount;
    const estimatedTotalBytes = isPartial ? Math.round((returnedBytes / returnedCount) * totalCount) : returnedBytes;
    if (estimatedTotalBytes <= DATASET_SIZE_HINT_BYTES) return '';
    const tail = isPartial
        ? `Full dataset (${totalCount} items) is ~${formatBytes(estimatedTotalBytes)} — ${NARROW_OUTPUT_HINT}.`
        : `Narrow with fields= or omit large fields to reduce size.`;
    return `[Returned ${returnedCount} of ${totalCount} items (~${formatBytes(returnedBytes)}). ${tail}]`;
}

/** Top-level dot prefixes of `fields`. Apify's `flatten` recurses, so the first segment suffices. */
export function extractDotPrefixes(fields: string[]): string[] {
    const prefixes = new Set<string>();
    for (const field of fields) {
        const dotIndex = field.indexOf('.');
        if (dotIndex > 0) {
            prefixes.add(field.slice(0, dotIndex));
        }
    }
    return [...prefixes];
}

const getDatasetItemsArgs = z.object({
    datasetId: z.string().min(1).describe('Dataset ID or username~dataset-name.'),
    clean: z
        .boolean()
        .optional()
        .describe(
            'If true, returns only non-empty items and skips hidden fields (starting with #). Shortcut for skipHidden=true and skipEmpty=true.',
        ),
    offset: z.number().optional().describe('Number of items to skip at the start. Default is 0.'),
    limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(`Maximum number of items to return. Defaults to ${DEFAULT_DATASET_ITEMS_LIMIT}.`),
    fields: z
        .string()
        .optional()
        .describe(
            'Comma-separated list of fields to include in results. ' +
                'Fields in output are sorted as specified. ' +
                'Use dot notation for nested objects (e.g. "metadata.url"); the server auto-flattens parent prefixes.',
        ),
    omit: z.string().optional().describe('Comma-separated list of fields to exclude from results.'),
    desc: z.boolean().optional().describe('If true, results are returned in reverse order (newest to oldest).'),
    flatten: z
        .string()
        .optional()
        .describe(
            'Comma-separated list of fields to flatten (e.g. flatten="metadata" turns {"metadata":{"url":"x"}} into {"metadata.url":"x"}). ' +
                'Normally derived automatically from dot-notation in `fields`; specify only as a diagnostic override.',
        ),
});

/**
 * https://docs.apify.com/api/v2/dataset-items-get
 */
export const getDatasetItems: ToolEntry = Object.freeze({
    type: TOOL_TYPE.INTERNAL,
    name: HelperTools.DATASET_GET_ITEMS,
    description: dedent`
        Retrieve dataset items with pagination, sorting, and field selection.
        For nested fields use dot notation (e.g., fields="metadata.url") — the server auto-flattens parent prefixes.
        Defaults limit to ${DEFAULT_DATASET_ITEMS_LIMIT}. Use clean=true to skip empty items and hidden fields.

        The results will include items along with pagination info (limit, offset) and total count.

        Results can be large (items may hold full page text/HTML). Prefer a small limit and a fields=
        projection first; the response reports the estimated full-dataset size so you can page with offset.

        USAGE:
        - Use when you need to read data from a dataset (all items or only selected fields).

        USAGE EXAMPLES:
        - user_input: Get first 20 items from dataset abd123
        - user_input: Get only metadata.url and title from dataset username~my-dataset`,
    inputSchema: z.toJSONSchema(getDatasetItemsArgs) as ToolInputSchema,
    outputSchema: datasetItemsOutputSchema,
    ajvValidate: compileSchema(z.toJSONSchema(getDatasetItemsArgs)),
    paymentRequired: true,
    annotations: {
        title: 'Get dataset items',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
    call: async (toolArgs: InternalToolArgs) => {
        const { args, apifyClient: client } = toolArgs;
        const parsed = getDatasetItemsArgs.parse(args);

        const fields = parseCommaSeparatedList(parsed.fields);
        const omit = parseCommaSeparatedList(parsed.omit);
        const flatten =
            parsed.flatten !== undefined ? parseCommaSeparatedList(parsed.flatten) : extractDotPrefixes(fields);

        const effectiveLimit = parsed.limit ?? DEFAULT_DATASET_ITEMS_LIMIT;
        const v = await client.dataset(parsed.datasetId).listItems({
            clean: parsed.clean,
            offset: parsed.offset,
            limit: effectiveLimit,
            fields,
            omit,
            desc: parsed.desc,
            flatten,
        });
        if (!v) {
            return buildMCPResponse({
                texts: [`Dataset '${parsed.datasetId}' not found.`],
                isError: true,
                telemetry: { toolStatus: TOOL_STATUS.SOFT_FAIL, failureCategory: FAILURE_CATEGORY.INVALID_INPUT },
            });
        }

        const structuredContent = {
            datasetId: parsed.datasetId,
            items: v.items,
            itemCount: v.items.length,
            totalItemCount: v.total,
            offset: parsed.offset ?? 0,
            limit: effectiveLimit,
        };

        const json = JSON.stringify(v);
        const sizeHint = buildDatasetItemsSizeHint(Buffer.byteLength(json, 'utf8'), v.items.length, v.total);
        const text = `\`\`\`json\n${json}\n\`\`\`${sizeHint ? `\n\n${sizeHint}` : ''}`;
        return { content: [{ type: 'text', text }], structuredContent };
    },
} as const);
