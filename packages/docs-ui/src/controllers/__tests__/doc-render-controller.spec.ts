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

// @vitest-environment jsdom

import { DOCS_NORMAL_EDITOR_UNIT_ID_KEY, DocumentFlavor, type ICommandInfo, JSONX, PositionedObjectLayoutType } from '@univerjs/core';
import { DocLayoutSessionStatus, RichTextEditingMutation } from '@univerjs/docs';
import { Subject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { DOCS_VIEW_KEY } from '../../basics/docs-view-key';
import { DocBackScrollRenderController } from '../render-controllers/back-scroll.render-controller';
import { DocRenderController } from '../render-controllers/doc.render-controller';

const mockScrollBarProps = vi.hoisted(() => [] as unknown[]);

vi.mock('@univerjs/engine-render', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@univerjs/engine-render')>();
    const PageLayoutType = {
        VERTICAL: 0,
        HORIZONTAL: 1,
    };

    class MockDocComponent {
        width = 0;
        height = 0;
        pageMarginLeft: number;
        pageMarginTop: number;
        pageLayoutType = PageLayoutType.VERTICAL;
        zIndex = 0;

        fillColors: unknown[] | null = null;

        constructor(_key: string, _skeleton?: unknown, config?: { pageMarginLeft?: number; pageMarginTop?: number; backgroundFillColor?: string; pageFillColor?: string; pageStrokeColor?: string; marginStrokeColor?: string }) {
            this.pageMarginLeft = config?.pageMarginLeft ?? 0;
            this.pageMarginTop = config?.pageMarginTop ?? 0;
            this.fillColors = [
                config?.backgroundFillColor,
                config?.pageFillColor,
                config?.pageStrokeColor,
                config?.marginStrokeColor,
            ];
        }

        changeSkeleton() {
            return this;
        }

        resize(width: number, height: number) {
            this.width = width;
            this.height = height;
            return this;
        }

        makeDirty() {
            return this;
        }

        setFillColors(...colors: unknown[]) {
            this.fillColors = colors;
            return this;
        }

        getOffsetConfig() {
            return {
                docsLeft: 0,
                docsTop: 0,
            };
        }
    }

    return {
        ...actual,
        DOCS_COMPONENT_BACKGROUND_LAYER_INDEX: 0,
        DocBackground: MockDocComponent,
        Documents: MockDocComponent,
        IRenderManagerService: () => undefined,
        Layer: class MockLayer {
            constructor(..._args: unknown[]) { }
        },
        PageLayoutType,
        ScrollBar: class MockScrollBar {
            constructor(...args: unknown[]) {
                mockScrollBarProps.push(args[1]);
            }
        },
        Viewport: class MockViewport {
            constructor(..._args: unknown[]) { }
            onMouseWheel() { }
        },
    };
});

vi.mock('../../services/selection/convert-text-range', () => ({
    NodePositionConvertToCursor: class MockNodePositionConvertToCursor {
        getRangePointData(position: { page?: number }) {
            const top = (position.page ?? 0) * 900 + 120;
            return {
                borderBoxPointGroup: [],
                contentBoxPointGroup: [[
                    { x: 80, y: top },
                    { x: 80, y: top },
                    { x: 80, y: top + 20 },
                    { x: 80, y: top + 20 },
                ]],
                cursorList: [],
            };
        }
    },
}));

function createControllerFixture(options?: {
    documentFlavor?: DocumentFlavor;
    fitToWidth?: {
        align?: 'center' | 'start';
        mode?: 'none' | 'fit-width';
        target?: 'viewport' | 'container';
    };
    pendingEditorBackgroundColor?: string | null;
    pages?: Array<Record<string, unknown>>;
    layoutProgress?: Array<{
        complete: boolean;
        anchorReady: boolean;
        didPublishAnchor?: boolean;
        elapsedTime: number;
        estimatedHeight?: number;
        estimatedPageCount?: number;
        pageCount?: number;
        publishedPageCount?: number;
        processedBlockCount?: number;
        totalBlockCount?: number;
    }>;
    anchorPageType?: number;
    anchorPage?: number;
    anchorPageAfterPublication?: number;
    activeRange?: {
        startOffset: number;
        endOffset: number;
        isActive: boolean;
    };
    drawings?: Record<string, {
        layoutType: PositionedObjectLayoutType;
    }>;
    hasCompleteLayout?: boolean;
    initialSkeletonDataMissing?: boolean;
    useWorker?: boolean;
    workerCompletes?: boolean;
    unitId?: string;
}) {
    mockScrollBarProps.length = 0;
    const commandCallbacks: Array<(command: ICommandInfo) => void> = [];
    const darkMode$ = new Subject<boolean>();
    const canvasElement = { style: {} as Record<string, string> };
    const canvasColorService = {
        getRenderColor: vi.fn((color: string) => color),
    };
    const layoutProgress = [...(options?.layoutProgress ?? [{
        complete: true,
        anchorReady: true,
        elapsedTime: 1,
    }])];
    let didPublishAnchor = false;
    let skeletonDataReadCount = 0;
    let publicationApplied = false;
    const skeleton = {
        calculate: vi.fn(),
        startIncrementalLayout: vi.fn(() => 1),
        stepIncrementalLayout: vi.fn(() => {
            const progress = layoutProgress.shift() ?? {
                complete: true,
                anchorReady: true,
                elapsedTime: 1,
            };
            const publishesAnchor = progress.didPublishAnchor ??
                (!didPublishAnchor && !progress.complete && progress.anchorReady);
            didPublishAnchor ||= publishesAnchor;
            return {
                generation: 1,
                publicationRevision: progress.complete ? 2 : 1,
                didPublish: progress.anchorReady,
                didPublishAnchor: publishesAnchor,
                publishedPageCount: progress.publishedPageCount ?? 1,
                reason: 'edit',
                mode: 'paginated',
                cancelled: false,
                laidOutThrough: 1,
                pageCount: progress.pageCount ?? 1,
                processedBlockCount: 1,
                totalBlockCount: 1,
                estimatedPageCount: 1,
                estimatedHeight: 900,
                maxBlockDuration: 1,
                ...progress,
            };
        }),
        cancelIncrementalLayout: vi.fn(),
        beginExternalLayout: vi.fn(),
        cancelExternalLayout: vi.fn(),
        applyLayoutPublication: vi.fn(() => {
            publicationApplied = true;
            return { didReplaceProtectedPages: false };
        }),
        hasCompleteLayout: vi.fn(() => options?.hasCompleteLayout ?? true),
        findNodePositionByCharIndex: vi.fn(() => ({
            page: publicationApplied
                ? options?.anchorPageAfterPublication ?? options?.anchorPage ?? 0
                : options?.anchorPage ?? 0,
            pageType: options?.anchorPageType ?? 0,
        })),
        getSkeletonData: vi.fn(() => {
            if (options?.initialSkeletonDataMissing && skeletonDataReadCount++ === 0) {
                return null;
            }
            return {
                pages: options?.pages ?? [{
                    pageWidth: 640,
                    pageHeight: 900,
                    skeDrawings: new Map(),
                    skeTables: new Map(),
                }],
            };
        }),
        getViewModel: vi.fn(() => ({
            getDataModel: vi.fn(() => ({
                getSnapshot: vi.fn(() => ({ disabled: false })),
            })),
        })),
    };
    const unitId = options?.unitId ?? 'doc-unit';
    const skeletonManager = {
        currentSkeletonBefore$: new Subject(),
        getSkeleton: vi.fn(() => skeleton),
        supportsIncrementalLayout: vi.fn(() =>
            unitId !== DOCS_NORMAL_EDITOR_UNIT_ID_KEY &&
            (options?.documentFlavor ?? DocumentFlavor.TRADITIONAL) !== DocumentFlavor.UNSPECIFIED),
        recalculate: vi.fn(() => {
            skeleton.calculate();
            return skeleton;
        }),
    };
    const viewport = {
        scrollX: 24,
        scrollY: 6_400,
        viewportScrollX: 48,
        viewportScrollY: 12_800,
        scrollByViewportDeltaVal: vi.fn(),
        calcViewportInfo: vi.fn(() => ({
            viewBound: {
                left: 0,
                top: 0,
            },
        })),
    };
    const context = {
        unitId,
        unit: {
            getUnitId: vi.fn(() => unitId),
            getSnapshot: vi.fn(() => ({
                documentStyle: {
                    documentFlavor: options?.documentFlavor ?? DocumentFlavor.TRADITIONAL,
                },
                drawings: options?.drawings,
            })),
        },
        scene: {
            width: 1_500,
            height: 1_000,
            attachControl: vi.fn(),
            onMouseWheel$: { subscribeEvent: vi.fn() },
            addLayer: vi.fn(),
            addObjects: vi.fn(),
            enableLayerCache: vi.fn(),
            transformByState: vi.fn(),
            getViewport: vi.fn(() => viewport),
        },
        engine: {
            canvasColorService,
            runRenderLoop: vi.fn(),
            stopRenderLoop: vi.fn(),
            getCanvas: vi.fn(() => ({
                getCanvasEle: vi.fn(() => canvasElement),
            })),
        },
        mainComponent: undefined as { width: number; height: number } | undefined,
        components: new Map(),
        activated$: new Subject<boolean>(),
    };
    const commandService = {
        onCommandExecuted: vi.fn((callback) => {
            commandCallbacks.push(callback);
            return { dispose: vi.fn() };
        }),
    };
    const pendingEditorRenderConfig = options?.pendingEditorBackgroundColor === undefined
        ? null
        : {
            canvasStyle: options.pendingEditorBackgroundColor == null
                ? {}
                : { backgroundColor: options.pendingEditorBackgroundColor },
        };
    const editorRenderConfig = pendingEditorRenderConfig;
    const pageLayoutService = {
        calculatePagePosition: vi.fn(),
    };
    const selectionManager = {
        refreshSelection: vi.fn(),
        getActiveTextRange: vi.fn(() => options?.activeRange),
    };
    const backScrollController = {
        scrollToRange: vi.fn(),
    };
    const renderManagerService = {
        getRenderUnitById: vi.fn(() => ({
            with: vi.fn((token) => token === DocBackScrollRenderController
                ? backScrollController
                : skeletonManager),
        })),
    };
    const layoutExecutorService = {
        getExecutor: vi.fn(() => options?.useWorker ? {} : null),
        getExecutorStatus: vi.fn(() => ({ state: 'active' })),
        recoverExecutor: vi.fn(() => Promise.resolve()),
        completeRecovery: vi.fn(),
        startLayout: vi.fn((identity) => options?.workerCompletes
            ? Promise.resolve({
                status: DocLayoutSessionStatus.ACCEPTED,
                step: {
                    ...identity,
                    modelRevision: 1,
                    metricsRevision: 1,
                    publication: { pages: [] },
                    progress: {
                        generation: 2,
                        publicationRevision: 1,
                        didPublish: true,
                        didPublishAnchor: true,
                        publishedPageCount: 20,
                        reason: 'edit',
                        mode: 'paginated',
                        complete: true,
                        cancelled: false,
                        anchorReady: true,
                        laidOutThrough: 20_000,
                        pageCount: 20,
                        processedBlockCount: 100,
                        totalBlockCount: 100,
                        estimatedPageCount: 20,
                        estimatedHeight: 18_000,
                        elapsedTime: 20,
                        maxBlockDuration: 3,
                    },
                },
            })
            : new Promise(() => {})),
        stepLayout: vi.fn(),
        publishBacklog: vi.fn(),
        cancelLayout: vi.fn(() => Promise.resolve()),
        disposeLayoutMount: vi.fn(() => Promise.resolve()),
    };

    const Controller = DocRenderController as unknown as new (...args: unknown[]) => DocRenderController;
    const controller = new Controller(
        context,
        commandService,
        { __attachScrollEvent: vi.fn() },
        skeletonManager,
        {
            isEditor: vi.fn(() => editorRenderConfig != null),
            getEditor: vi.fn(() => null),
            getEditorRenderConfig: vi.fn(() => editorRenderConfig),
        },
        renderManagerService,
        {
            getCurrentUnitOfType: vi.fn(() => ({
                getUnitId: vi.fn(() => unitId),
            })),
        },
        pageLayoutService,
        selectionManager,
        {
            getOptions: vi.fn(() => ({
                mode: options?.fitToWidth?.mode ?? 'none',
                target: options?.fitToWidth?.target ?? 'viewport',
                align: options?.fitToWidth?.align ?? 'center',
            })),
        },
        { darkMode$ },
        layoutExecutorService,
        { error: vi.fn() }
    );

    return {
        commandCallbacks,
        controller,
        context,
        canvasElement,
        canvasColorService,
        skeletonManager,
        viewport,
        backScrollController,
        pageLayoutService,
        selectionManager,
        layoutExecutorService,
    };
}

describe('doc render controller', () => {
    it('disables only the horizontal scrollbar for container-fitted embedded docs', () => {
        createControllerFixture({
            fitToWidth: {
                mode: 'fit-width',
                target: 'container',
                align: 'start',
            },
        });

        expect(mockScrollBarProps[0]).toMatchObject({
            enableHorizontal: false,
        });
    });

    it('keeps the horizontal scrollbar for normal docs', () => {
        createControllerFixture();

        expect(mockScrollBarProps[0]).toMatchObject({
            enableHorizontal: true,
        });
    });

    it('refreshes page layout and selection after rich text mutations resize the document', async () => {
        const { commandCallbacks, pageLayoutService, selectionManager } = createControllerFixture();

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: [],
            },
        } satisfies ICommandInfo);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

        expect(pageLayoutService.calculatePagePosition).toHaveBeenCalledTimes(1);
        expect(selectionManager.refreshSelection).toHaveBeenCalledTimes(1);
    });

    it('does not start document layout when an overlay-only drawing moves', () => {
        const { commandCallbacks, skeletonManager } = createControllerFixture({
            drawings: {
                'drawing-1': {
                    layoutType: PositionedObjectLayoutType.WRAP_NONE,
                },
            },
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: JSONX.getInstance().replaceOp(
                    ['drawings', 'drawing-1', 'docTransform', 'positionH'],
                    { posOffset: 10 },
                    { posOffset: 20 }
                ),
            },
        } satisfies ICommandInfo);

        expect(skeletonManager.getSkeleton().startIncrementalLayout).not.toHaveBeenCalled();
        expect(skeletonManager.recalculate).not.toHaveBeenCalled();
    });

    it.each([
        PositionedObjectLayoutType.INLINE,
        PositionedObjectLayoutType.WRAP_SQUARE,
        PositionedObjectLayoutType.WRAP_TOP_AND_BOTTOM,
    ])('reflows when a layout-participating drawing moves (layout type %s)', (layoutType) => {
        const { commandCallbacks, skeletonManager } = createControllerFixture({
            drawings: {
                'drawing-1': { layoutType },
            },
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: JSONX.getInstance().replaceOp(
                    ['drawings', 'drawing-1', 'docTransform', 'positionV'],
                    { posOffset: 10 },
                    { posOffset: 20 }
                ),
            },
        } satisfies ICommandInfo);

        expect(skeletonManager.getSkeleton().startIncrementalLayout).toHaveBeenCalledTimes(1);
    });

    it('reflows when a drawing switches between wrapping and overlay layout', () => {
        const { commandCallbacks, skeletonManager } = createControllerFixture({
            drawings: {
                'drawing-1': {
                    layoutType: PositionedObjectLayoutType.WRAP_NONE,
                },
            },
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: JSONX.getInstance().replaceOp(
                    ['drawings', 'drawing-1', 'layoutType'],
                    PositionedObjectLayoutType.WRAP_SQUARE,
                    PositionedObjectLayoutType.WRAP_NONE
                ),
            },
        } satisfies ICommandInfo);

        expect(skeletonManager.getSkeleton().startIncrementalLayout).toHaveBeenCalledTimes(1);
    });

    it('does not recompute global page positions for an incomplete edit publication', () => {
        const { commandCallbacks, pageLayoutService, selectionManager } = createControllerFixture({
            layoutProgress: [{
                complete: false,
                anchorReady: false,
                elapsedTime: 1,
            }],
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: [],
            },
        } satisfies ICommandInfo);

        expect(pageLayoutService.calculatePagePosition).not.toHaveBeenCalled();
        expect(selectionManager.refreshSelection).not.toHaveBeenCalled();
    });

    it('refreshes selection without repositioning the document from a stable incomplete anchor page', async () => {
        const { commandCallbacks, pageLayoutService, selectionManager } = createControllerFixture({
            layoutProgress: [{
                complete: false,
                anchorReady: true,
                elapsedTime: 1,
            }],
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: [],
            },
        } satisfies ICommandInfo);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

        expect(pageLayoutService.calculatePagePosition).not.toHaveBeenCalled();
        expect(selectionManager.refreshSelection).toHaveBeenCalledTimes(1);
    });

    it('publishes the edited page on the main thread before handing the tail to the Worker', async () => {
        const { commandCallbacks, controller, layoutExecutorService, selectionManager, skeletonManager } = createControllerFixture({
            useWorker: true,
            pages: Array.from({ length: 5 }, () => ({
                pageWidth: 640,
                pageHeight: 900,
                skeDrawings: new Map(),
                skeTables: new Map(),
            })),
            layoutProgress: Array.from({ length: 5 }, (_, pageIndex) => ({
                complete: false,
                anchorReady: true,
                didPublishAnchor: pageIndex === 0,
                elapsedTime: 1,
                pageCount: 20,
                publishedPageCount: pageIndex + 1,
            })),
        });
        const skeleton = skeletonManager.getSkeleton();

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: [],
            },
        } satisfies ICommandInfo);

        expect(skeleton.startIncrementalLayout).toHaveBeenCalledTimes(1);
        expect(skeleton.beginExternalLayout).not.toHaveBeenCalled();

        for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }

        expect(selectionManager.refreshSelection).toHaveBeenCalledTimes(1);
        expect(skeleton.beginExternalLayout).not.toHaveBeenCalled();

        await new Promise<void>((resolve) => setTimeout(resolve, 160));

        expect(skeleton.beginExternalLayout).toHaveBeenCalledWith({
            reason: 'edit',
            protectedPageRange: {
                startPageIndex: 0,
                endPageIndex: 4,
            },
        });
        expect(layoutExecutorService.startLayout).toHaveBeenCalledTimes(1);

        controller.dispose();
    });

    it('derives the incremental anchor from a body TextX edit when text ranges are absent', async () => {
        const { backScrollController, commandCallbacks, selectionManager, skeletonManager, viewport } = createControllerFixture();
        document.dispatchEvent(new KeyboardEvent('keydown'));
        viewport.scrollX = 0;
        viewport.scrollY = 900;
        viewport.viewportScrollX = 0;
        viewport.viewportScrollY = 1_800;
        document.dispatchEvent(new Event('beforeinput'));
        selectionManager.refreshSelection.mockImplementation(() => {
            viewport.scrollX = 0;
            viewport.scrollY = 1_200;
            viewport.viewportScrollX = 0;
            viewport.viewportScrollY = 2_400;
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                textRanges: null,
                actions: ['body', {
                    et: 'text-x',
                    e: [
                        { t: 'r', len: 1_792 },
                        { t: 'i', len: 1, body: { dataStream: 'Z' } },
                    ],
                }],
            },
        } satisfies ICommandInfo);

        expect(skeletonManager.getSkeleton().startIncrementalLayout).toHaveBeenCalledWith({
            reason: 'edit',
            anchor: 1_792,
            invalidation: {
                oldStart: 1_792,
                oldEnd: 1_792,
                newEnd: 1_793,
            },
        });
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        expect(viewport.scrollByViewportDeltaVal).not.toHaveBeenCalled();
        // The foreground skeleton is sufficient to paint the edited glyph, but its
        // page coordinates are not stable until the background pass reaches a page
        // boundary. Never back-scroll with those transient coordinates.
        expect(backScrollController.scrollToRange).not.toHaveBeenCalled();
    });

    it('keeps the local caret as the priority anchor when a remote edit dirties an earlier page', () => {
        const { commandCallbacks, controller, skeletonManager } = createControllerFixture({
            useWorker: true,
            activeRange: {
                startOffset: 9_000,
                endOffset: 9_000,
                isActive: true,
            },
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                isSync: true,
                textRanges: null,
                actions: ['body', {
                    et: 'text-x',
                    e: [
                        { t: 'r', len: 10 },
                        { t: 'i', len: 1, body: { dataStream: 'B' } },
                    ],
                }],
            },
        } satisfies ICommandInfo);

        expect(skeletonManager.getSkeleton().startIncrementalLayout).toHaveBeenCalledWith({
            reason: 'edit',
            anchor: 9_000,
            priorityAnchor: 9_000,
            invalidation: {
                oldStart: 10,
                oldEnd: 10,
                newEnd: 11,
            },
            foregroundPageCount: 5,
            foregroundBudgetMs: 28,
            preserveInteractionWindow: true,
        });

        controller.dispose();
    });

    it('keeps the caret at the same viewport offset when a remote edit moves it to a later page', async () => {
        const { commandCallbacks, controller, viewport } = createControllerFixture({
            useWorker: true,
            workerCompletes: true,
            anchorPage: 1,
            anchorPageAfterPublication: 3,
            activeRange: {
                startOffset: 9_000,
                endOffset: 9_000,
                isActive: true,
            },
            pages: Array.from({ length: 20 }, () => ({
                pageWidth: 640,
                pageHeight: 900,
                skeDrawings: new Map(),
                skeTables: new Map(),
            })),
            layoutProgress: Array.from({ length: 5 }, (_, pageIndex) => ({
                complete: false,
                anchorReady: true,
                didPublishAnchor: pageIndex === 0,
                elapsedTime: 1,
                pageCount: 20,
                publishedPageCount: pageIndex + 2,
            })),
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                isSync: true,
                textRanges: null,
                actions: ['body', {
                    et: 'text-x',
                    e: [
                        { t: 'r', len: 10 },
                        { t: 'i', len: 1, body: { dataStream: 'B' } },
                    ],
                }],
            },
        } satisfies ICommandInfo);

        for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 180));

        expect(viewport.scrollByViewportDeltaVal).toHaveBeenCalledWith({
            viewportScrollX: 0,
            viewportScrollY: 1_800,
        });

        controller.dispose();
    });

    it('keeps UNSPECIFIED editor mutations on the synchronous layout path', () => {
        const { commandCallbacks, skeletonManager } = createControllerFixture({
            documentFlavor: DocumentFlavor.UNSPECIFIED,
            unitId: DOCS_NORMAL_EDITOR_UNIT_ID_KEY,
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: DOCS_NORMAL_EDITOR_UNIT_ID_KEY,
                actions: [],
            },
        } satisfies ICommandInfo);

        expect(skeletonManager.recalculate).toHaveBeenCalledTimes(1);
        expect(skeletonManager.getSkeleton().startIncrementalLayout).not.toHaveBeenCalled();
    });

    it('does not back-scroll a nested table anchor from a partial layout', async () => {
        const { backScrollController, commandCallbacks } = createControllerFixture({
            anchorPage: -1,
            anchorPageType: 3,
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                textRanges: null,
                actions: ['body', {
                    et: 'text-x',
                    e: [
                        { t: 'r', len: 1_688 },
                        { t: 'i', len: 1, body: { dataStream: 'T' } },
                    ],
                }],
            },
        } satisfies ICommandInfo);

        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        expect(backScrollController.scrollToRange).not.toHaveBeenCalled();
    });

    it('keeps non-editor UNSPECIFIED mutations on the synchronous layout path', () => {
        const { commandCallbacks, skeletonManager } = createControllerFixture({
            documentFlavor: DocumentFlavor.UNSPECIFIED,
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: [],
            },
        } satisfies ICommandInfo);

        expect(skeletonManager.recalculate).toHaveBeenCalledTimes(1);
        expect(skeletonManager.getSkeleton().startIncrementalLayout).not.toHaveBeenCalled();
    });

    it('reserves estimated traditional tail height while background layout is incomplete', async () => {
        const { commandCallbacks, context } = createControllerFixture({
            layoutProgress: [{
                complete: false,
                anchorReady: true,
                elapsedTime: 8,
                estimatedPageCount: 20,
                estimatedHeight: 18_000,
                processedBlockCount: 10,
                totalBlockCount: 200,
            }],
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: [],
            },
        } satisfies ICommandInfo);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

        expect(context.mainComponent?.height).toBe(18_420);
        expect(context.scene.transformByState).toHaveBeenCalledWith(expect.objectContaining({ height: 18_420 }));
    });

    it('uses the first published page width instead of the default scene width on first open', async () => {
        const { context, skeletonManager } = createControllerFixture({
            hasCompleteLayout: false,
            initialSkeletonDataMissing: true,
            layoutProgress: [{
                complete: false,
                anchorReady: true,
                elapsedTime: 8,
                estimatedPageCount: 20,
                estimatedHeight: 18_000,
            }],
        });
        skeletonManager.currentSkeletonBefore$.next(skeletonManager.getSkeleton());
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

        expect(context.mainComponent?.width).toBe(640);
        expect(context.mainComponent?.height).toBe(18_420);
        expect(context.scene.transformByState).toHaveBeenCalledWith({ width: 640, height: 18_420 });
    });

    it('preserves only the vertical flow extent from the last complete layout', async () => {
        const { commandCallbacks, context } = createControllerFixture({
            layoutProgress: [{
                complete: false,
                anchorReady: true,
                elapsedTime: 8,
                estimatedPageCount: 20,
                estimatedHeight: 18_000,
            }],
        });
        if (context.mainComponent != null) {
            context.mainComponent.width = 1_500;
            context.mainComponent.height = 20_000;
        }

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: [],
            },
        } satisfies ICommandInfo);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

        expect(context.mainComponent?.width).toBe(640);
        expect(context.mainComponent?.height).toBe(20_000);
    });

    it('refreshes selection for the foreground anchor and final layout only', () => {
        vi.useFakeTimers();
        vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => setTimeout(() => callback({
            didTimeout: false,
            timeRemaining: () => 12,
        }), 0));
        vi.stubGlobal('cancelIdleCallback', (id: number) => clearTimeout(id));
        const { commandCallbacks, pageLayoutService, selectionManager } = createControllerFixture({
            layoutProgress: [
                { complete: false, anchorReady: true, elapsedTime: 8 },
                { complete: false, anchorReady: true, elapsedTime: 16 },
                { complete: true, anchorReady: true, elapsedTime: 24 },
            ],
        });

        commandCallbacks[0]({
            id: RichTextEditingMutation.id,
            params: {
                unitId: 'doc-unit',
                actions: [],
            },
        } satisfies ICommandInfo);
        vi.runAllTimers();

        expect(pageLayoutService.calculatePagePosition).toHaveBeenCalledTimes(1);
        expect(selectionManager.refreshSelection).toHaveBeenCalledTimes(2);
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('keeps modern doc width anchored to page width when a table grows wider than the text column', () => {
        const { context, skeletonManager } = createControllerFixture({
            documentFlavor: DocumentFlavor.MODERN,
            pages: [{
                pageWidth: 960,
                pageHeight: Number.POSITIVE_INFINITY,
                width: 960,
                height: 640,
                marginLeft: 66.66666666666667,
                marginRight: 66.66666666666667,
                marginTop: 72,
                marginBottom: 72,
                skeDrawings: new Map(),
                skeTables: new Map([['table-1', {
                    left: 0,
                    top: 180,
                    width: 1254,
                    height: 240,
                }]]),
            }],
        });

        skeletonManager.currentSkeletonBefore$.next(skeletonManager.getSkeleton());

        expect(context.mainComponent?.width).toBe(960);
        expect((context.components.get(DOCS_VIEW_KEY.BACKGROUND) as { width: number }).width).toBe(960);
    });

    it('keeps modern doc width anchored to page width when a floating drawing extends past the page', () => {
        const { context, skeletonManager } = createControllerFixture({
            documentFlavor: DocumentFlavor.MODERN,
            pages: [{
                pageWidth: 960,
                pageHeight: Number.POSITIVE_INFINITY,
                width: 826.6666666666667,
                height: 640,
                marginLeft: 66.66666666666667,
                marginRight: 66.66666666666667,
                marginTop: 72,
                marginBottom: 72,
                skeDrawings: new Map([['drawing-1', {
                    aLeft: 1051.6084250425697,
                    aTop: 82.39,
                    width: 160,
                    height: 96,
                }]]),
                skeTables: new Map(),
            }],
        });

        skeletonManager.currentSkeletonBefore$.next(skeletonManager.getSkeleton());

        expect(context.mainComponent?.width).toBe(960);
        expect((context.components.get(DOCS_VIEW_KEY.BACKGROUND) as { width: number }).width).toBe(960);
    });

    it('keeps internal editor doc background transparent before the render config is registered', () => {
        const { canvasElement, context, skeletonManager } = createControllerFixture({
            documentFlavor: DocumentFlavor.UNSPECIFIED,
            unitId: DOCS_NORMAL_EDITOR_UNIT_ID_KEY,
            pages: [{
                pageWidth: 300,
                pageHeight: 80,
                skeDrawings: new Map(),
                skeTables: new Map(),
            }],
        });

        skeletonManager.currentSkeletonBefore$.next(skeletonManager.getSkeleton());

        expect(canvasElement.style.backgroundColor).toBe('transparent');
        expect((context.components.get(DOCS_VIEW_KEY.BACKGROUND) as { fillColors: unknown[] }).fillColors).toEqual([
            'transparent',
            'transparent',
            'transparent',
            'transparent',
        ]);
    });

    it('keeps editor doc background transparent when the host provides a surface color', () => {
        const { canvasElement, context, skeletonManager } = createControllerFixture({
            documentFlavor: DocumentFlavor.UNSPECIFIED,
            pendingEditorBackgroundColor: '#fff',
            pages: [{
                pageWidth: 300,
                pageHeight: 80,
                skeDrawings: new Map(),
                skeTables: new Map(),
            }],
        });

        skeletonManager.currentSkeletonBefore$.next(skeletonManager.getSkeleton());

        expect(canvasElement.style.backgroundColor).toBe('#fff');
        expect((context.components.get(DOCS_VIEW_KEY.BACKGROUND) as { fillColors: unknown[] }).fillColors).toEqual([
            'transparent',
            'transparent',
            'transparent',
            'transparent',
        ]);
    });
});
