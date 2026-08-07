/**
 * Copyright 2023-present DreamNum Co., Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { cpuUsage } from 'node:process';
import {
    createDocumentModelWithStyle,
    DataStreamTreeTokenType,
    DocumentDataModel,
    DocumentFlavor,
    DrawingTypeEnum,
    JSONX,
    LocaleService,
    ObjectRelativeFromH,
    ObjectRelativeFromV,
    PositionedObjectLayoutType,
    TextX,
    TextXActionType,
} from '@univerjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentSkeleton } from '../components/docs/layout/doc-skeleton';
import { DocumentViewModel } from '../components/docs/view-model/document-view-model';
import { DocumentLayoutSession } from '../worker-layout';

type LayoutPublication = ReturnType<DocumentLayoutSession['step']>['publication'];

function normalizeSkeleton(value: unknown): unknown {
    if (value instanceof Map) {
        return [...value].map(([key, item]) => [key, normalizeSkeleton(item)]);
    }
    if (Array.isArray(value)) {
        return value.map(normalizeSkeleton);
    }
    if (value != null && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value)
                .filter(([key]) => key !== 'parent' && key !== 'skeListLevel' && key !== 'drawingAnchor')
                .map(([key, item]) => [key, normalizeSkeleton(item)])
        );
    }
    return value;
}

function percentile(samples: number[], ratio: number): number {
    const sorted = [...samples].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)] ?? 0;
}

function expectBoundedPatchTransfer(samples: number[]): void {
    expect(samples.length).toBeGreaterThan(0);
    expect(percentile(samples, 0.95)).toBeLessThan(50);
    expect(Math.max(...samples)).toBeLessThan(100);
}

describe('worker document layout session', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('publishes structured-cloneable pages without a DOM', () => {
        vi.stubGlobal('document', undefined);
        vi.stubGlobal('OffscreenCanvas', class {
            getContext() {
                return {
                    font: '',
                    textBaseline: 'alphabetic',
                    measureText(content: string) {
                        return {
                            width: content.length * 7,
                            fontBoundingBoxAscent: 9,
                            fontBoundingBoxDescent: 3,
                            actualBoundingBoxAscent: 8,
                            actualBoundingBoxDescent: 2,
                        };
                    },
                };
            }
        });

        const dataModel = createDocumentModelWithStyle(
            `${'Worker layout content '.repeat(40)}\rSecond paragraph.\r`,
            {}
        );
        dataModel.updateDocumentStyle({ documentFlavor: DocumentFlavor.TRADITIONAL });
        dataModel.updateDocumentDataPageSize(240, 180);
        const localeService = new LocaleService();
        const session = new DocumentLayoutSession(dataModel, localeService);
        const targetModel = new DocumentDataModel(structuredClone(dataModel.getSnapshot()));
        const targetSkeleton = DocumentSkeleton.create(new DocumentViewModel(targetModel), new LocaleService());
        targetSkeleton.calculate();
        const synchronousModel = new DocumentDataModel(structuredClone(dataModel.getSnapshot()));
        const synchronousSkeleton = DocumentSkeleton.create(new DocumentViewModel(synchronousModel), new LocaleService());
        synchronousSkeleton.calculate();
        const initialGeneration = session.start({ reason: 'initial' });
        let initialResult = session.step(initialGeneration, 0);
        for (let step = 0; step < 1_000 && !initialResult.progress.complete; step++) {
            initialResult = session.step(initialGeneration, 0);
        }
        expect(initialResult.progress.complete).toBe(true);

        const body = dataModel.getBody();
        if (body == null) {
            throw new Error('Expected the test document body.');
        }
        targetSkeleton.beginExternalLayout({ reason: 'edit' });
        const generation = session.start({
            reason: 'edit',
            anchor: Math.floor(body.dataStream.length / 3),
        });
        const publications: LayoutPublication[] = [];
        const transferDurations: number[] = [];
        let sawPlaceholderTail = false;

        let result = session.step(generation, 0);
        publications.push(result.publication);
        if (result.publication != null) {
            const transferStart = cpuUsage();
            const transferredPublication = structuredClone(result.publication);
            targetSkeleton.applyLayoutPublication(transferredPublication, result.progress);
            const transferCpu = cpuUsage(transferStart);
            transferDurations.push((transferCpu.user + transferCpu.system) / 1_000);
            if (result.progress.didPublishAnchor && !result.progress.complete) {
                const partialSkeleton = targetSkeleton.getSkeletonData();
                if (partialSkeleton == null) {
                    throw new Error('Expected a published skeleton.');
                }
                const tail = partialSkeleton.pages.slice(result.progress.publishedPageCount);
                sawPlaceholderTail = tail.length > 0 && tail.every((page) => page.isLayoutPlaceholder);
            }
        }
        for (let step = 0; step < 1_000 && !result.progress.complete; step++) {
            result = session.step(generation, 0);
            publications.push(result.publication);
            if (result.publication != null) {
                const transferStart = cpuUsage();
                const transferredPublication = structuredClone(result.publication);
                targetSkeleton.applyLayoutPublication(transferredPublication, result.progress);
                const transferCpu = cpuUsage(transferStart);
                transferDurations.push((transferCpu.user + transferCpu.system) / 1_000);
                if (result.progress.didPublishAnchor && !result.progress.complete) {
                    const partialSkeleton = targetSkeleton.getSkeletonData();
                    if (partialSkeleton == null) {
                        throw new Error('Expected a published skeleton.');
                    }
                    const tail = partialSkeleton.pages.slice(result.progress.publishedPageCount);
                    sawPlaceholderTail = tail.length > 0 && tail.every((page) => page.isLayoutPlaceholder);
                }
            }
        }

        expect(result.progress).toMatchObject({ complete: true, cancelled: false });
        expect(sawPlaceholderTail).toBe(true);
        const pagePublications = publications.flatMap((publication) =>
            publication?.kind === 'page' ? publication.pages : []
        );
        expect(pagePublications.length).toBeGreaterThan(1);
        expect(publications.every((publication) =>
            publication == null || publication.kind !== 'page' || publication.pages.length <= 1
        )).toBe(true);
        const geometryPublications = publications.filter((publication) => publication != null);
        expect(geometryPublications[0]?.resources.reset).toBe(true);
        expect(geometryPublications.slice(1).every((publication) => !publication.resources.reset)).toBe(true);
        expect(() => structuredClone(publications)).not.toThrow();
        expect(DocumentLayoutSession.hydratePage(pagePublications[0]).sections.length).toBeGreaterThan(0);
        expectBoundedPatchTransfer(transferDurations);
        expect(normalizeSkeleton(targetSkeleton.getSkeletonData())).toEqual(
            normalizeSkeleton(synchronousSkeleton.getSkeletonData())
        );

        session.dispose();
        targetSkeleton.dispose();
        synchronousSkeleton.dispose();
        dataModel.dispose();
        targetModel.dispose();
        synchronousModel.dispose();
        localeService.dispose();
    });

    it('preserves logical offsets across sequential page publications with explicit page breaks', () => {
        vi.stubGlobal('document', undefined);
        vi.stubGlobal('OffscreenCanvas', class {
            getContext() {
                return {
                    font: '',
                    textBaseline: 'alphabetic',
                    measureText(content: string) {
                        return {
                            width: content.length * 7,
                            fontBoundingBoxAscent: 9,
                            fontBoundingBoxDescent: 3,
                            actualBoundingBoxAscent: 8,
                            actualBoundingBoxDescent: 2,
                        };
                    },
                };
            }
        });

        const pageBreak = DataStreamTreeTokenType.PAGE_BREAK;
        const phrase = 'The target sentence ends here.';
        const content = [
            `First explicit page${pageBreak}`,
            `Second explicit page${pageBreak}`,
            `Third explicit page${pageBreak}`,
            `Fourth explicit page${pageBreak}`,
            `${phrase}\r`,
        ].join('');
        const dataModel = createDocumentModelWithStyle(content, {});
        dataModel.updateDocumentStyle({ documentFlavor: DocumentFlavor.TRADITIONAL });
        dataModel.updateDocumentDataPageSize(240, 180);
        const localeService = new LocaleService();
        const session = new DocumentLayoutSession(dataModel, localeService);
        const targetModel = new DocumentDataModel(structuredClone(dataModel.getSnapshot()));
        const targetSkeleton = DocumentSkeleton.create(new DocumentViewModel(targetModel), new LocaleService());
        const synchronousModel = new DocumentDataModel(structuredClone(dataModel.getSnapshot()));
        const synchronousSkeleton = DocumentSkeleton.create(new DocumentViewModel(synchronousModel), new LocaleService());
        synchronousSkeleton.calculate();
        targetSkeleton.beginExternalLayout({ reason: 'initial' });

        const generation = session.start({ reason: 'initial' });
        let result = session.step(generation, 0);
        for (let step = 0; step < 1_000; step++) {
            if (result.publication != null) {
                targetSkeleton.applyLayoutPublication(structuredClone(result.publication), result.progress);
            }
            if (result.progress.complete) {
                break;
            }
            result = session.step(generation, 0);
        }

        expect(result.progress).toMatchObject({ complete: true, cancelled: false });
        expect(normalizeSkeleton(targetSkeleton.getSkeletonData())).toEqual(
            normalizeSkeleton(synchronousSkeleton.getSkeletonData())
        );
        const expectedOffset = content.indexOf(phrase) + phrase.length;
        const targetPosition = targetSkeleton.findNodePositionByCharIndex(expectedOffset, true);
        if (targetPosition == null) {
            throw new Error('Expected the published Worker skeleton to resolve the target offset');
        }
        expect(targetSkeleton.findCharIndexByPosition(targetPosition)).toBe(expectedOffset);

        session.dispose();
        targetSkeleton.dispose();
        synchronousSkeleton.dispose();
        dataModel.dispose();
        targetModel.dispose();
        synchronousModel.dispose();
        localeService.dispose();
    });

    it('keeps an interactive page mounted until the complete Worker layout is adopted atomically', () => {
        vi.stubGlobal('document', undefined);
        vi.stubGlobal('OffscreenCanvas', class {
            getContext() {
                return {
                    font: '',
                    textBaseline: 'alphabetic',
                    measureText(content: string) {
                        return {
                            width: content.length * 7,
                            fontBoundingBoxAscent: 9,
                            fontBoundingBoxDescent: 3,
                            actualBoundingBoxAscent: 8,
                            actualBoundingBoxDescent: 2,
                        };
                    },
                };
            }
        });

        const dataModel = createDocumentModelWithStyle(`${'Protected page content '.repeat(240)}\r`, {});
        dataModel.updateDocumentStyle({ documentFlavor: DocumentFlavor.TRADITIONAL });
        dataModel.updateDocumentDataPageSize(240, 180);
        const localeService = new LocaleService();
        const session = new DocumentLayoutSession(dataModel, localeService);
        const targetModel = new DocumentDataModel(structuredClone(dataModel.getSnapshot()));
        const targetSkeleton = DocumentSkeleton.create(new DocumentViewModel(targetModel), new LocaleService());
        targetSkeleton.calculate();

        const initialGeneration = session.start({ reason: 'initial' });
        let initialResult = session.step(initialGeneration, 0);
        for (let step = 0; step < 2_000 && !initialResult.progress.complete; step++) {
            initialResult = session.step(initialGeneration, 0);
        }
        expect(initialResult.progress.complete).toBe(true);

        const anchor = Math.floor((dataModel.getBody()?.dataStream.length ?? 0) / 3);
        const textX = new TextX();
        textX.push({ t: TextXActionType.RETAIN, len: anchor });
        textX.push({ t: TextXActionType.INSERT, len: 1, body: { dataStream: 'X' } });
        const actions = JSONX.getInstance().editOp(textX.serialize(), ['body']);
        dataModel.apply(actions);
        targetModel.apply(actions);
        session.resetDataModel(dataModel);
        targetSkeleton.getViewModel().reset(targetModel);

        const mainGeneration = targetSkeleton.startIncrementalLayout({
            reason: 'edit',
            anchor,
            invalidation: { oldStart: anchor, oldEnd: anchor, newEnd: anchor + 1 },
        });
        let mainProgress = targetSkeleton.stepIncrementalLayout(mainGeneration, 8);
        for (let step = 0; step < 2_000 && !mainProgress.didPublishAnchor; step++) {
            mainProgress = targetSkeleton.stepIncrementalLayout(mainGeneration, 8);
        }
        expect(mainProgress.didPublishAnchor).toBe(true);
        const protectedPageIndex = targetSkeleton.findNodePositionByCharIndex(anchor)?.page ?? -1;
        const protectedPage = targetSkeleton.getSkeletonData()?.pages[protectedPageIndex];
        expect(protectedPageIndex).toBeGreaterThanOrEqual(0);
        expect(protectedPage).toBeDefined();

        targetSkeleton.beginExternalLayout({
            reason: 'edit',
            protectedPageRange: {
                startPageIndex: protectedPageIndex,
                endPageIndex: protectedPageIndex,
            },
        });
        const workerGeneration = session.start({
            reason: 'edit',
            anchor,
            invalidation: { oldStart: anchor, oldEnd: anchor, newEnd: anchor + 1 },
        });
        let workerResult = session.step(workerGeneration, 0);
        let changedProtectedPublication = false;
        let didReplaceProtectedPages = false;
        for (let step = 0; step < 2_000; step++) {
            if (workerResult.publication != null) {
                if (workerResult.publication.kind === 'page' && !changedProtectedPublication) {
                    const protectedPublication = workerResult.publication.pages.find(
                        (page) => page.pageIndex === protectedPageIndex
                    );
                    if (protectedPublication != null) {
                        protectedPublication.page.pageWidth += 1;
                        changedProtectedPublication = true;
                    }
                }
                const applyResult = targetSkeleton.applyLayoutPublication(workerResult.publication, workerResult.progress);
                didReplaceProtectedPages ||= applyResult.didReplaceProtectedPages;
                if (!workerResult.progress.complete) {
                    expect(targetSkeleton.getSkeletonData()?.pages[protectedPageIndex]).toBe(protectedPage);
                }
            }
            if (workerResult.progress.complete) {
                break;
            }
            workerResult = session.step(workerGeneration, 0);
        }

        expect(workerResult.progress.complete).toBe(true);
        expect(changedProtectedPublication).toBe(true);
        expect(didReplaceProtectedPages).toBe(true);
        expect(targetSkeleton.getSkeletonData()?.pages[protectedPageIndex]).not.toBe(protectedPage);
        expect(targetSkeleton.getSkeletonData()?.pages[protectedPageIndex]?.isLayoutPlaceholder).not.toBe(true);

        session.dispose();
        targetSkeleton.dispose();
        dataModel.dispose();
        targetModel.dispose();
        localeService.dispose();
    });

    it('publishes inline drawings with the page that owns their flow geometry', () => {
        vi.stubGlobal('document', undefined);
        vi.stubGlobal('OffscreenCanvas', class {
            getContext() {
                return {
                    font: '',
                    textBaseline: 'alphabetic',
                    measureText(content: string) {
                        return {
                            width: content.length * 7,
                            fontBoundingBoxAscent: 9,
                            fontBoundingBoxDescent: 3,
                            actualBoundingBoxAscent: 8,
                            actualBoundingBoxDescent: 2,
                        };
                    },
                };
            }
        });

        const drawingId = 'inline-picture';
        const content = [
            `Before${DataStreamTreeTokenType.CUSTOM_BLOCK}after${DataStreamTreeTokenType.PARAGRAPH}`,
            ...Array.from(
                { length: 20 },
                (_, index) => `Paragraph ${index} fills the following pages.${DataStreamTreeTokenType.PARAGRAPH}`
            ),
        ].join('');
        const sourceModel = createDocumentModelWithStyle(content, {});
        const snapshot = sourceModel.getSnapshot();
        if (snapshot.body == null) {
            throw new Error('Expected the drawing test document body.');
        }
        snapshot.body.customBlocks = [{
            startIndex: content.indexOf(DataStreamTreeTokenType.CUSTOM_BLOCK),
            blockId: drawingId,
        }];
        snapshot.drawings = {
            [drawingId]: {
                drawingId,
                drawingType: DrawingTypeEnum.DRAWING_BLOCK,
                unitId: snapshot.id,
                subUnitId: snapshot.id,
                layoutType: PositionedObjectLayoutType.INLINE,
                docTransform: {
                    angle: 0,
                    positionH: { relativeFrom: ObjectRelativeFromH.PAGE, posOffset: 0 },
                    positionV: { relativeFrom: ObjectRelativeFromV.PARAGRAPH, posOffset: 0 },
                    size: { width: 100, height: 50 },
                },
            },
        };
        const dataModel = new DocumentDataModel(snapshot);
        dataModel.updateDocumentStyle({ documentFlavor: DocumentFlavor.TRADITIONAL });
        dataModel.updateDocumentDataPageSize(240, 180);
        const localeService = new LocaleService();
        const session = new DocumentLayoutSession(dataModel, localeService);
        const generation = session.start({ reason: 'initial' });
        const publishedDrawingIds = new Set<string>();
        let result = session.step(generation, 0);
        for (let step = 0; step < 1_000; step++) {
            if (result.publication?.kind === 'page') {
                for (const pagePublication of result.publication.pages) {
                    for (const [publishedDrawingId] of pagePublication.page.skeDrawings) {
                        publishedDrawingIds.add(publishedDrawingId);
                    }
                }
            }
            if (result.progress.complete) {
                break;
            }
            result = session.step(generation, 0);
        }

        expect(result.progress).toMatchObject({ complete: true, cancelled: false });
        expect(result.progress.pageCount).toBeGreaterThan(1);
        expect(publishedDrawingIds).toEqual(new Set([drawingId]));

        session.dispose();
        dataModel.dispose();
        sourceModel.dispose();
        localeService.dispose();
    });

    it('publishes modern documents as bounded continuous block patches', () => {
        vi.stubGlobal('document', undefined);
        vi.stubGlobal('OffscreenCanvas', class {
            getContext() {
                return {
                    font: '',
                    textBaseline: 'alphabetic',
                    measureText(content: string) {
                        return {
                            width: content.length * 7,
                            fontBoundingBoxAscent: 9,
                            fontBoundingBoxDescent: 3,
                            actualBoundingBoxAscent: 8,
                            actualBoundingBoxDescent: 2,
                        };
                    },
                };
            }
        });

        const content = Array.from(
            { length: 24 },
            (_, index) => `Modern paragraph ${index} is laid out independently.\r`
        ).join('');
        const dataModel = createDocumentModelWithStyle(content, {});
        dataModel.updateDocumentStyle({ documentFlavor: DocumentFlavor.MODERN });
        dataModel.updateDocumentDataPageSize(320, Number.POSITIVE_INFINITY);
        const localeService = new LocaleService();
        const session = new DocumentLayoutSession(dataModel, localeService);
        const targetModel = new DocumentDataModel(structuredClone(dataModel.getSnapshot()));
        const targetSkeleton = DocumentSkeleton.create(new DocumentViewModel(targetModel), new LocaleService());
        const synchronousModel = new DocumentDataModel(structuredClone(dataModel.getSnapshot()));
        let synchronousSkeleton = DocumentSkeleton.create(new DocumentViewModel(synchronousModel), new LocaleService());
        synchronousSkeleton.calculate();
        targetSkeleton.beginExternalLayout({ reason: 'initial' });

        const generation = session.start({ reason: 'initial' });
        const blockLineCounts: number[] = [];
        const publications: LayoutPublication[] = [];
        const transferDurations: number[] = [];
        let result = session.step(generation, 0);
        for (let step = 0; step < 1_000; step++) {
            if (result.publication != null) {
                publications.push(result.publication);
                expect(result.publication.kind).toBe('block');
                if (result.publication.kind === 'block') {
                    blockLineCounts.push(result.publication.block.flow.lines.length);
                }
                const transferStart = cpuUsage();
                const transferredPublication = structuredClone(result.publication);
                targetSkeleton.applyLayoutPublication(transferredPublication, result.progress);
                const transferCpu = cpuUsage(transferStart);
                transferDurations.push((transferCpu.user + transferCpu.system) / 1_000);
            }
            if (result.progress.complete) {
                break;
            }
            result = session.step(generation, 0);
        }

        const finalLineCount = synchronousSkeleton.getSkeletonData()?.pages[0].sections.flatMap(
            (section) => section.columns
        ).flatMap((column) => column.lines).length ?? 0;
        expect(result.progress).toMatchObject({ mode: 'continuous', complete: true, pageCount: 1 });
        expect(publications.length).toBeGreaterThan(10);
        expect(Math.max(...blockLineCounts.slice(1))).toBeLessThan(finalLineCount);
        expect(() => structuredClone(publications)).not.toThrow();
        expectBoundedPatchTransfer(transferDurations);
        expect(normalizeSkeleton(targetSkeleton.getSkeletonData())).toEqual(
            normalizeSkeleton(synchronousSkeleton.getSkeletonData())
        );

        const anchor = content.indexOf('Modern paragraph 12') + 'Modern paragraph '.length;
        const insertedText = 'EDIT-';
        const textX = new TextX();
        textX.push({ t: TextXActionType.RETAIN, len: anchor });
        textX.push({
            t: TextXActionType.INSERT,
            len: insertedText.length,
            body: { dataStream: insertedText },
        });
        const actions = JSONX.getInstance().editOp(textX.serialize(), ['body']);
        dataModel.apply(actions);
        targetModel.apply(actions);
        synchronousModel.apply(actions);
        session.resetDataModel(dataModel);
        synchronousSkeleton.dispose();
        synchronousSkeleton = DocumentSkeleton.create(new DocumentViewModel(synchronousModel), new LocaleService());
        synchronousSkeleton.calculate();
        targetSkeleton.beginExternalLayout({ reason: 'edit' });

        const editGeneration = session.start({
            reason: 'edit',
            anchor,
            invalidation: {
                oldStart: anchor,
                oldEnd: anchor,
                newEnd: anchor + insertedText.length,
            },
        });
        let editResult = session.step(editGeneration, 0);
        let firstEditBlockLineIndex: number | null = null;
        const editTransferDurations: number[] = [];
        for (let step = 0; step < 1_000; step++) {
            if (editResult.publication != null) {
                if (editResult.publication.kind === 'block' && firstEditBlockLineIndex == null) {
                    firstEditBlockLineIndex = editResult.publication.block.flow.lineIndex;
                }
                const transferStart = cpuUsage();
                const transferredPublication = structuredClone(editResult.publication);
                targetSkeleton.applyLayoutPublication(transferredPublication, editResult.progress);
                const transferCpu = cpuUsage(transferStart);
                editTransferDurations.push((transferCpu.user + transferCpu.system) / 1_000);
            }
            if (editResult.progress.complete) {
                break;
            }
            editResult = session.step(editGeneration, 0);
        }

        expect(firstEditBlockLineIndex).not.toBeNull();
        expect(firstEditBlockLineIndex).toBeGreaterThan(0);
        expectBoundedPatchTransfer(editTransferDurations);
        expect(normalizeSkeleton(targetSkeleton.getSkeletonData())).toEqual(
            normalizeSkeleton(synchronousSkeleton.getSkeletonData())
        );

        session.dispose();
        targetSkeleton.dispose();
        synchronousSkeleton.dispose();
        dataModel.dispose();
        targetModel.dispose();
        synchronousModel.dispose();
        localeService.dispose();
    });
});
