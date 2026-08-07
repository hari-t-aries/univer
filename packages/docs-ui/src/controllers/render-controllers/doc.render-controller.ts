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

import { type DocumentDataModel, DocumentFlavor, type EventState, ICommandService, type ICommandInfo, type IDocDrawingBase, ILogService, Inject, isInternalEditorID, IUniverInstanceService, JSON1, type JSONXActions, type Nullable, PositionedObjectLayoutType, RxDisposable, TextX, TextXActionType, ThemeService, UniverInstanceType } from '@univerjs/core';
import { DocLayoutExecutorService, DocSelectionManagerService, DocSkeletonManagerService, type IRichTextEditingMutationParams, RichTextEditingMutation } from '@univerjs/docs';
import { DocBackground, type DocumentSkeleton, Documents, type IDocumentLayoutInvalidation, type IDocumentLayoutProgress, type IDocumentLayoutProtectedPageRange, type IDocumentSkeletonPage, IRenderManagerService, type IRenderContext, type IRenderModule, type IWheelEvent, Layer, PageLayoutType, ScrollBar, Viewport } from '@univerjs/engine-render';
import { fromEvent, merge, takeUntil } from 'rxjs';
import { DOCS_COMPONENT_BACKGROUND_LAYER_INDEX, DOCS_COMPONENT_DEFAULT_Z_INDEX, DOCS_COMPONENT_HEADER_LAYER_INDEX, DOCS_COMPONENT_MAIN_LAYER_INDEX, DOCS_VIEW_KEY, VIEWPORT_KEY } from '../../basics/docs-view-key';
import { DocLayoutCoordinatorService } from '../../services/doc-layout-coordinator.service';
import { DocPageLayoutService } from '../../services/doc-page-layout.service';
import { resolveDocRenderBackground } from '../../services/doc-render-background';
import { DocViewScaleService } from '../../services/doc-view-scale';
import { IEditorService } from '../../services/editor/editor-manager.service';
import { NodePositionConvertToCursor } from '../../services/selection/convert-text-range';
import { DocSelectionRenderService } from '../../services/selection/doc-selection-render.service';
import { getAnchorBounding } from '../../services/selection/text-range';

function getBodyMutationInvalidation(
    actions: JSONXActions,
    segmentId?: string
): IDocumentLayoutInvalidation | undefined {
    if (segmentId || actions == null || actions.length !== 2 || actions[0] !== 'body') {
        return undefined;
    }

    const editComponent = actions[1];
    if (
        typeof editComponent !== 'object' ||
        editComponent == null ||
        !('et' in editComponent) ||
        editComponent.et !== TextX.name ||
        !('e' in editComponent) ||
        !Array.isArray(editComponent.e)
    ) {
        return undefined;
    }

    let oldOffset = 0;
    let newOffset = 0;
    let invalidation: IDocumentLayoutInvalidation | undefined;
    let sawTrailingRetain = false;
    for (const action of editComponent.e) {
        if (typeof action !== 'object' || action == null || !('t' in action) || !('len' in action)) {
            return undefined;
        }

        const length = action.len;
        if (typeof length !== 'number' || !Number.isFinite(length) || length < 0) {
            return undefined;
        }

        const isPlainRetain = action.t === TextXActionType.RETAIN &&
            !('body' in action) &&
            !('oldBody' in action) &&
            !('coverType' in action);
        if (isPlainRetain) {
            oldOffset += length;
            newOffset += length;
            sawTrailingRetain ||= invalidation != null;
            continue;
        }
        if (sawTrailingRetain) {
            // Multiple disjoint edits need more than one offset transform. Fall
            // back to ordinary suffix pagination instead of reusing a wrong tail.
            return undefined;
        }

        invalidation ??= {
            oldStart: oldOffset,
            oldEnd: oldOffset,
            newEnd: newOffset,
        };
        switch (action.t) {
            case TextXActionType.RETAIN:
                oldOffset += length;
                newOffset += length;
                break;
            case TextXActionType.INSERT:
                newOffset += length;
                break;
            case TextXActionType.DELETE:
                oldOffset += length;
                break;
            default:
                return undefined;
        }
        invalidation.oldEnd = oldOffset;
        invalidation.newEnd = newOffset;
    }

    return invalidation;
}

interface IDrawingLayoutTransition {
    before?: PositionedObjectLayoutType;
    after?: PositionedObjectLayoutType;
}

function isPositionedObjectLayoutType(value: unknown): value is PositionedObjectLayoutType {
    switch (value) {
        case PositionedObjectLayoutType.INLINE:
        case PositionedObjectLayoutType.WRAP_NONE:
        case PositionedObjectLayoutType.WRAP_POLYGON:
        case PositionedObjectLayoutType.WRAP_SQUARE:
        case PositionedObjectLayoutType.WRAP_THROUGH:
        case PositionedObjectLayoutType.WRAP_TIGHT:
        case PositionedObjectLayoutType.WRAP_TOP_AND_BOTTOM:
            return true;
        default:
            return false;
    }
}

function getDrawingLayoutType(value: unknown): PositionedObjectLayoutType | undefined {
    if (typeof value !== 'object' || value == null || !('layoutType' in value)) {
        return undefined;
    }

    const layoutType = value.layoutType;
    return isPositionedObjectLayoutType(layoutType) ? layoutType : undefined;
}

function isRichTextEditingMutationParams(value: unknown): value is IRichTextEditingMutationParams {
    return typeof value === 'object' && value != null &&
        'unitId' in value && typeof value.unitId === 'string' &&
        'actions' in value && (value.actions == null || Array.isArray(value.actions));
}

const EDIT_WORKER_RESUME_DELAY_MS = 150;

interface IDocLayoutViewportAnchor {
    offset: number;
    relativeLeft: number;
    relativeTop: number;
}

/**
 * Returns false only when a mutation is proven to touch overlay-only drawings.
 *
 * WRAP_NONE drawings are positioned independently from text, so moving, resizing,
 * rotating, or switching them between front/behind text must refresh drawing
 * geometry without starting a document layout generation. Every uncertain case
 * remains conservative and reflows.
 */
export function doesDocMutationRequireLayout(
    actions: JSONXActions,
    drawings: Record<string, IDocDrawingBase> | undefined
): boolean {
    if (actions == null || !Array.isArray(actions) || actions.length === 0) {
        return true;
    }

    const transitions = new Map<string, IDrawingLayoutTransition>();
    let sawComponent = false;
    let drawingOnly = true;

    try {
        const cursor = JSON1.type.readCursor(actions);
        cursor.traverse(null, (component) => {
            sawComponent = true;
            const path = cursor.getPath();
            const drawingId = path[1];
            if (path[0] !== 'drawings' || typeof drawingId !== 'string') {
                drawingOnly = false;
                return;
            }

            const transition = transitions.get(drawingId) ?? {};
            if (path.length === 2) {
                transition.before = getDrawingLayoutType(component.r);
                transition.after = getDrawingLayoutType(component.i);
            } else if (path.length === 3 && path[2] === 'layoutType') {
                transition.before = isPositionedObjectLayoutType(component.r)
                    ? component.r
                    : transition.before;
                transition.after = isPositionedObjectLayoutType(component.i)
                    ? component.i
                    : transition.after;
            }
            transitions.set(drawingId, transition);
        });
    } catch {
        return true;
    }

    if (!sawComponent || !drawingOnly || transitions.size === 0) {
        return true;
    }

    for (const [drawingId, transition] of transitions) {
        const currentLayoutType = drawings?.[drawingId]?.layoutType;
        const before = transition.before ?? currentLayoutType;
        const after = transition.after ?? currentLayoutType;
        if (
            before == null ||
            after == null ||
            before !== PositionedObjectLayoutType.WRAP_NONE ||
            after !== PositionedObjectLayoutType.WRAP_NONE
        ) {
            return true;
        }
    }

    return false;
}

export class DocRenderController extends RxDisposable implements IRenderModule {
    private readonly _layoutCoordinator = new DocLayoutCoordinatorService();
    private _layoutRequestId = 0;
    private _workerHandoffTimer: ReturnType<typeof setTimeout> | null = null;
    private _recoveryViewportAnchor: IDocLayoutViewportAnchor | null = null;
    private _reservedLayoutWidth = 0;
    private _reservedLayoutHeight = 0;

    constructor(
        private readonly _context: IRenderContext<DocumentDataModel>,
        @ICommandService private readonly _commandService: ICommandService,
        @Inject(DocSelectionRenderService) private readonly _docSelectionRenderService: DocSelectionRenderService,
        @Inject(DocSkeletonManagerService) private readonly _docSkeletonManagerService: DocSkeletonManagerService,
        @IEditorService private readonly _editorService: IEditorService,
        @IRenderManagerService private readonly _renderManagerService: IRenderManagerService,
        @IUniverInstanceService private readonly _univerInstanceService: IUniverInstanceService,
        @Inject(DocPageLayoutService) private readonly _docPageLayoutService: DocPageLayoutService,
        @Inject(DocSelectionManagerService) private readonly _textSelectionManagerService: DocSelectionManagerService,
        @Inject(DocViewScaleService) private readonly _docViewScaleService: DocViewScaleService,
        @Inject(ThemeService) private readonly _themeService: ThemeService,
        @Inject(DocLayoutExecutorService) private readonly _docLayoutExecutorService: DocLayoutExecutorService,
        @ILogService private readonly _logService: ILogService
    ) {
        super();

        this.disposeWithMe(this._layoutCoordinator);

        this._addNewRender();
        this._initRenderRefresh();
        this._initCommandListener();
        this._initThemeListener();
    }

    reRender(
        unitId: string,
        anchor?: number,
        invalidation?: IDocumentLayoutInvalidation,
        priorityAnchor?: number
    ) {
        const docSkeletonManagerService = this._renderManagerService.getRenderUnitById(unitId)?.with(DocSkeletonManagerService);
        if (!docSkeletonManagerService) {
            return;
        }

        const skeleton = docSkeletonManagerService.getSkeleton();
        if (!skeleton) {
            return;
        }

        // TODO: `disabled` is only used for read only demo, and will be removed in the future.
        const disabled = !!skeleton.getViewModel().getDataModel().getSnapshot().disabled;
        if (disabled) {
            return;
        }

        if (!docSkeletonManagerService.supportsIncrementalLayout()) {
            docSkeletonManagerService.recalculate();
            return;
        }

        this._scheduleLayout(unitId, skeleton, { reason: 'edit', anchor, priorityAnchor, invalidation });
    }

    override dispose(): void {
        if (this._workerHandoffTimer != null) {
            clearTimeout(this._workerHandoffTimer);
            this._workerHandoffTimer = null;
        }
        this._recoveryViewportAnchor = null;
        super.dispose();
    }

    refreshCustomBlockPresentation(unitId: string): boolean {
        const skeleton = this._renderManagerService.getRenderUnitById(unitId)?.with(DocSkeletonManagerService)?.getSkeleton();
        if (skeleton == null) {
            return false;
        }

        const result = skeleton.refreshCustomBlockPresentationViewports();
        if (result.didRefresh) {
            this._context.mainComponent?.makeDirty(true);
            this._context.components.get(DOCS_VIEW_KEY.BACKGROUND)?.makeDirty(true);
        }

        return !result.requiresLayout;
    }

    private _scheduleLayout(
        unitId: string,
        skeleton: DocumentSkeleton,
        options: {
            reason: 'initial' | 'edit';
            anchor?: number;
            priorityAnchor?: number;
            invalidation?: IDocumentLayoutInvalidation;
        }
    ) {
        const layoutRequestId = ++this._layoutRequestId;
        if (this._workerHandoffTimer != null) {
            clearTimeout(this._workerHandoffTimer);
            this._workerHandoffTimer = null;
        }
        const isInitialLayout = options.reason === 'initial';
        const docsComponent = this._context.mainComponent;
        if (!(docsComponent instanceof Documents)) {
            return;
        }
        if (skeleton.hasCompleteLayout()) {
            // Editing keeps the previous complete document extent along the flow
            // axis. The scene is a viewport and may still have its 1500px default,
            // so it must never seed document geometry.
            this._reservedLayoutWidth = Math.max(this._reservedLayoutWidth, docsComponent.width || 0);
            this._reservedLayoutHeight = Math.max(this._reservedLayoutHeight, docsComponent.height || 0);
        } else {
            // First-open layout has no stable extent to preserve. Let the first
            // published page establish its real cross-axis size immediately.
            this._reservedLayoutWidth = 0;
            this._reservedLayoutHeight = 0;
        }

        const createCallbacks = (
            refreshIncompleteAnchorSelection: boolean,
            refreshCompleteSelection: boolean,
            preserveEditingSelection: boolean
        ) => ({
            onProgress: (
                progress: IDocumentLayoutProgress,
                publication?: Parameters<DocumentSkeleton['applyLayoutPublication']>[0] | null
            ) => {
                if (!progress.didPublish) {
                    return;
                }

                const completionViewportAnchor = publication != null && progress.complete && !isInitialLayout &&
                    this._recoveryViewportAnchor == null
                    ? this._captureViewportAnchor(
                        skeleton,
                        options.priorityAnchor ?? options.anchor,
                        undefined
                    )
                    : null;
                if (publication != null) {
                    skeleton.applyLayoutPublication(publication, progress);
                }

                // REFACTOR: @Jocs, should not use scroll bar to indicate a Zen Editor. refactor after support modern doc.
                const editorRenderConfig = this._editorService.getEditorRenderConfig(unitId);
                if (editorRenderConfig && !editorRenderConfig.scrollBar) {
                    this._context.mainComponent?.makeDirty(true);
                    this._context.components.get(DOCS_VIEW_KEY.BACKGROUND)?.makeDirty(true);
                    return;
                }

                this._recalculateSizeBySkeleton(skeleton, progress);
                if (progress.complete) {
                    this._docLayoutExecutorService.completeRecovery(unitId);
                    if (refreshCompleteSelection) {
                        this._refreshPagePositionAndSelection(preserveEditingSelection);
                    } else {
                        this._refreshPagePosition();
                    }
                    this._restoreViewportAnchor(skeleton, completionViewportAnchor);
                    this._restoreRecoveryViewportAnchor(skeleton);
                } else if (isInitialLayout) {
                    this._refreshPagePosition();
                } else if (progress.didPublishAnchor && refreshIncompleteAnchorSelection) {
                    // The foreground pass replaces the edited page's line and glyph objects.
                    // Rebuild the caret/selection immediately from its stable document offsets;
                    // otherwise TextRange keeps drawing against the previous page objects until
                    // the background pass completes. Back-scroll deliberately ignores incomplete
                    // layouts, so this geometry refresh cannot move the user's viewport.
                    this._textSelectionManagerService.refreshSelection(undefined, preserveEditingSelection);
                }

                // Size and page translation belong to the same visual publication as
                // page content. Mark render objects dirty only after both are ready so
                // the browser cannot paint a left-aligned intermediate frame.
                this._context.mainComponent?.makeDirty(true);
                this._context.components.get(DOCS_VIEW_KEY.BACKGROUND)?.makeDirty(true);
            },
        });
        const mainThreadCallbacks = createCallbacks(true, true, !isInitialLayout);
        if (this._docLayoutExecutorService.getExecutor() == null) {
            this._layoutCoordinator.schedule(skeleton, options, mainThreadCallbacks);
            return;
        }

        const scheduleWorker = (
            protectedPageRange?: IDocumentLayoutProtectedPageRange,
            allowRecovery = true
        ) => {
            if (layoutRequestId !== this._layoutRequestId) {
                return;
            }

            this._layoutCoordinator.scheduleWorker(
                unitId,
                skeleton,
                this._docLayoutExecutorService,
                options,
                protectedPageRange,
                createCallbacks(false, true, !isInitialLayout),
                (error: unknown) => {
                    if (allowRecovery) {
                        this._recoveryViewportAnchor = this._captureViewportAnchor(
                            skeleton,
                            options.priorityAnchor ?? options.anchor,
                            options.invalidation
                        );
                        const diagnostic = error instanceof Error ? error.message : String(error);
                        this._logService.warn('[DocRenderController]: restarting the document layout Worker after a fatal layout failure.', error);
                        this._docLayoutExecutorService.recoverExecutor(unitId, diagnostic).then(() => {
                            if (layoutRequestId === this._layoutRequestId) {
                                scheduleWorker(protectedPageRange, false);
                            }
                        }).catch((recoveryError: unknown) => {
                            this._logService.error('[DocRenderController]: document layout Worker recovery failed; using main-thread layout.', recoveryError);
                            this._layoutCoordinator.schedule(skeleton, options, mainThreadCallbacks);
                        });
                        return;
                    }
                    this._logService.error('[DocRenderController]: Worker layout failed; using main-thread layout.', error);
                    this._layoutCoordinator.schedule(skeleton, options, mainThreadCallbacks);
                }
            );
        };

        if (isInitialLayout) {
            scheduleWorker();
            return;
        }

        this._layoutCoordinator.schedule(skeleton, {
            ...options,
            anchor: options.priorityAnchor ?? options.anchor,
            foregroundPageCount: 5,
            foregroundBudgetMs: 28,
            preserveInteractionWindow: options.priorityAnchor != null && options.priorityAnchor !== options.anchor,
        }, {
            onProgress: mainThreadCallbacks.onProgress,
            onForegroundReady: (progress) => {
                const protectedPageRange = this._resolveProtectedPageRange(
                    skeleton,
                    options.priorityAnchor ?? options.anchor,
                    progress
                );
                this._workerHandoffTimer = setTimeout(() => {
                    this._workerHandoffTimer = null;
                    scheduleWorker(protectedPageRange);
                }, EDIT_WORKER_RESUME_DELAY_MS);
            },
        });
    }

    private _resolveProtectedPageRange(
        skeleton: DocumentSkeleton,
        anchor: number | undefined,
        progress: IDocumentLayoutProgress
    ): IDocumentLayoutProtectedPageRange | undefined {
        const pages = skeleton.getSkeletonData()?.pages;
        if (pages == null || pages.length === 0 || progress.publishedPageCount <= 0) {
            return undefined;
        }

        const publishedEndPageIndex = Math.min(progress.publishedPageCount, pages.length) - 1;
        let startPageIndex = anchor == null
            ? Math.max(0, publishedEndPageIndex - 4)
            : skeleton.findNodePositionByCharIndex(anchor)?.page ?? -1;
        if (startPageIndex < 0 || startPageIndex > publishedEndPageIndex) {
            startPageIndex = Math.max(0, publishedEndPageIndex - 4);
        }

        while (
            startPageIndex <= publishedEndPageIndex &&
            pages[startPageIndex]?.isLayoutPlaceholder
        ) {
            startPageIndex++;
        }
        if (startPageIndex > publishedEndPageIndex) {
            return undefined;
        }

        return {
            startPageIndex,
            endPageIndex: publishedEndPageIndex,
        };
    }

    private _captureViewportAnchor(
        skeleton: DocumentSkeleton,
        offset: number | undefined,
        invalidation: IDocumentLayoutInvalidation | undefined
    ): IDocLayoutViewportAnchor | null {
        if (offset == null) {
            return null;
        }
        const previousOffset = invalidation == null || offset < invalidation.oldStart
            ? offset
            : offset < invalidation.newEnd
                ? invalidation.oldStart
                : offset - (invalidation.newEnd - invalidation.oldEnd);
        const position = skeleton.findNodePositionByCharIndex(previousOffset);
        const docsComponent = this._context.mainComponent;
        const viewport = this._context.scene.getViewport(VIEWPORT_KEY.VIEW_MAIN);
        if (position == null || !(docsComponent instanceof Documents) || viewport == null) {
            return null;
        }

        const offsetConfig = docsComponent.getOffsetConfig();
        const convertor = new NodePositionConvertToCursor(offsetConfig, skeleton);
        const { contentBoxPointGroup } = convertor.getRangePointData(position, position);
        const anchor = getAnchorBounding(contentBoxPointGroup);
        const viewBound = viewport.calcViewportInfo().viewBound;
        return {
            offset,
            relativeLeft: anchor.left + offsetConfig.docsLeft - viewBound.left,
            relativeTop: anchor.top + offsetConfig.docsTop - viewBound.top,
        };
    }

    private _restoreRecoveryViewportAnchor(skeleton: DocumentSkeleton): void {
        const captured = this._recoveryViewportAnchor;
        if (captured == null) {
            return;
        }
        this._recoveryViewportAnchor = null;

        this._restoreViewportAnchor(skeleton, captured);
    }

    private _restoreViewportAnchor(
        skeleton: DocumentSkeleton,
        captured: IDocLayoutViewportAnchor | null
    ): void {
        if (captured == null) {
            return;
        }

        const position = skeleton.findNodePositionByCharIndex(captured.offset);
        const docsComponent = this._context.mainComponent;
        const viewport = this._context.scene.getViewport(VIEWPORT_KEY.VIEW_MAIN);
        if (position == null || !(docsComponent instanceof Documents) || viewport == null) {
            return;
        }

        const offsetConfig = docsComponent.getOffsetConfig();
        const convertor = new NodePositionConvertToCursor(offsetConfig, skeleton);
        const { contentBoxPointGroup } = convertor.getRangePointData(position, position);
        const anchor = getAnchorBounding(contentBoxPointGroup);
        const viewBound = viewport.calcViewportInfo().viewBound;
        viewport.scrollByViewportDeltaVal({
            viewportScrollX: anchor.left + offsetConfig.docsLeft - viewBound.left - captured.relativeLeft,
            viewportScrollY: anchor.top + offsetConfig.docsTop - viewBound.top - captured.relativeTop,
        });
    }

    private _addNewRender() {
        const { scene, engine } = this._context;

        const viewMain = new Viewport(VIEWPORT_KEY.VIEW_MAIN, scene, {
            left: 0,
            top: 0,
            bottom: 0,
            right: 0,
            isWheelPreventDefaultX: true,
        });

        scene.attachControl();

        const pointerDownSubscription = scene.onPointerDown$?.subscribeEvent(() => {
            this._layoutCoordinator.deferBackgroundWork();
        });
        if (pointerDownSubscription != null) {
            this.disposeWithMe(pointerDownSubscription);
        }
        if (typeof document !== 'undefined') {
            this.disposeWithMe(merge(
                fromEvent(document, 'keydown', { capture: true }),
                fromEvent(document, 'beforeinput', { capture: true })
            ).pipe(
                takeUntil(this.dispose$)
            ).subscribe(() => {
                const currentDocUnit = this._univerInstanceService.getCurrentUnitOfType(UniverInstanceType.UNIVER_DOC);
                if (currentDocUnit?.getUnitId() === this._context.unitId) {
                    this._layoutCoordinator.deferBackgroundWork();
                }
            }));
        }

        scene.onMouseWheel$.subscribeEvent((evt: unknown, state: EventState) => {
            const currentDocUnit = this._univerInstanceService.getCurrentUnitOfType(UniverInstanceType.UNIVER_DOC);
            if (currentDocUnit?.getUnitId() !== this._context.unitId) {
                return;
            }

            const e = evt as IWheelEvent;
            this._layoutCoordinator.deferBackgroundWork();
            if (e.ctrlKey) {
                const deltaFactor = Math.abs(e.deltaX);
                let scrollNum = deltaFactor < 40 ? 0.2 : deltaFactor < 80 ? 0.4 : 0.2;
                scrollNum *= e.deltaY > 0 ? -1 : 1;
                if (scene.scaleX < 1) {
                    scrollNum /= 2;
                }

                if (scene.scaleX + scrollNum > 4) {
                    scene.scale(4, 4);
                } else if (scene.scaleX + scrollNum < 0.1) {
                    scene.scale(0.1, 0.1);
                } else {
                    // const value = e.deltaY > 0 ? 0.1 : -0.1;
                    // scene.scaleBy(scrollNum, scrollNum);
                    e.preventDefault();
                }
            } else {
                viewMain.onMouseWheel(e, state);
            }
        });

        // TODO@wzhudev: this shouldn't be a config, because we may render different units at the same time.
        // @jikkai: hasScroll has never been set before, so I commented it out.
        // const hasScroll = this._configService.getConfig('hasScroll') as Nullable<boolean>;
        // if (hasScroll !== false) {
        // eslint-disable-next-line no-new
        new ScrollBar(viewMain, {
            enableHorizontal: this._shouldEnableHorizontalScrollBar(),
        });
        // }

        scene.addLayer(
            new Layer(scene, [], DOCS_COMPONENT_MAIN_LAYER_INDEX),
            new Layer(scene, [], DOCS_COMPONENT_HEADER_LAYER_INDEX)
        );

        this._addComponent();

        const frameFn = () => scene.render();
        this.disposeWithMe(this._context.activated$.subscribe((activated) => {
            if (activated) {
                // TODO: we should attach the context object to the RenderContext object on scene.canvas.
                engine.runRenderLoop(frameFn);
            } else {
                // Stop the render loop when the render unit is deactivated.
                engine.stopRenderLoop(frameFn);
            }
        }));

        // Attach scroll event after main viewport created.
        this._docSelectionRenderService.__attachScrollEvent();
    }

    private _shouldEnableHorizontalScrollBar(): boolean {
        const options = this._docViewScaleService.getOptions();
        return !(options.mode === 'fit-width' && options.target === 'container' && options.align === 'start');
    }

    private _addComponent() {
        const { scene, unit: documentModel, components } = this._context;
        const DEFAULT_PAGE_MARGIN_LEFT = 20;
        const DEFAULT_PAGE_MARGIN_TOP = 20;
        const config = {
            pageMarginLeft: DEFAULT_PAGE_MARGIN_LEFT,
            pageMarginTop: DEFAULT_PAGE_MARGIN_TOP,
            ...this._getEditorBackgroundConfig(),
        };

        const documents = new Documents(DOCS_VIEW_KEY.MAIN, undefined, config);
        documents.zIndex = DOCS_COMPONENT_DEFAULT_Z_INDEX;
        const docBackground = new DocBackground(DOCS_VIEW_KEY.BACKGROUND, undefined, config);
        docBackground.zIndex = DOCS_COMPONENT_DEFAULT_Z_INDEX;

        this._context.mainComponent = documents;
        components.set(DOCS_VIEW_KEY.MAIN, documents);
        components.set(DOCS_VIEW_KEY.BACKGROUND, docBackground);

        scene.addObjects([documents], DOCS_COMPONENT_MAIN_LAYER_INDEX);
        scene.addObjects([docBackground], DOCS_COMPONENT_BACKGROUND_LAYER_INDEX);

        if (!this._isEditorRenderUnit(documentModel.getUnitId())) {
            scene.enableLayerCache(DOCS_COMPONENT_MAIN_LAYER_INDEX);
        }
    }

    private _initRenderRefresh() {
        this._docSkeletonManagerService.currentSkeletonBefore$.pipe(takeUntil(this.dispose$)).subscribe((param) => {
            this._create(param);
        });
    }

    private _create(skeleton: Nullable<DocumentSkeleton>) {
        if (!skeleton) {
            return;
        }

        const { mainComponent, components } = this._context;

        const docsComponent = mainComponent as Documents;
        const docBackground = components.get(DOCS_VIEW_KEY.BACKGROUND) as DocBackground;

        docsComponent.changeSkeleton(skeleton);
        docBackground.changeSkeleton(skeleton);
        this._syncCanvasBackground();

        const { unitId } = this._context;

        if (skeleton.getSkeletonData() == null) {
            this._scheduleLayout(unitId, skeleton, { reason: 'initial' });
            return;
        }

        // REFACTOR: @Jocs, should not use scroll bar to indicate a Zen Editor. refactor after support modern doc.
        const editorRenderConfig = this._editorService.getEditorRenderConfig(unitId);
        if (editorRenderConfig && !editorRenderConfig.scrollBar) {
            this._context.mainComponent?.makeDirty();

            return;
        }

        this._recalculateSizeBySkeleton(skeleton);
        this._refreshPagePositionAndSelection();
    }

    private _initCommandListener() {
        const updateCommandList = [RichTextEditingMutation.id];

        this.disposeWithMe(this._commandService.onCommandExecuted((command: ICommandInfo) => {
            // TODO@Jocs: performance, only update the skeleton when the command is related to the current unit.
            if (updateCommandList.includes(command.id)) {
                const params = command.params;
                if (!isRichTextEditingMutationParams(params)) {
                    return;
                }
                const { unitId, textRanges } = params;
                if (!doesDocMutationRequireLayout(params.actions, this._context.unit.getSnapshot().drawings)) {
                    return;
                }
                const bodyRanges = textRanges?.filter((range) => !range.segmentId) ?? [];
                const invalidation = getBodyMutationInvalidation(params.actions, params.segmentId);
                const anchor = invalidation?.oldStart ?? (bodyRanges.length > 0
                    ? Math.min(...bodyRanges.map((range) => range.startOffset))
                    : undefined);
                const activeRange = this._textSelectionManagerService.getActiveTextRange();
                const priorityAnchor = activeRange?.endOffset ?? bodyRanges.find((range) => range.isActive)?.endOffset;

                this.reRender(unitId, anchor, invalidation, priorityAnchor);
            }
        }));
    }

    private _initThemeListener() {
        this.disposeWithMe(this._themeService.darkMode$.pipe(takeUntil(this.dispose$)).subscribe(() => {
            this._syncCanvasBackground();
            this._context.mainComponent?.makeDirty(true);
            this._context.components.get(DOCS_VIEW_KEY.BACKGROUND)?.makeDirty(true);
        }));
    }

    private _refreshPagePositionAndSelection(preserveEditing = false) {
        this._refreshPagePosition();
        if (this._isEditorRenderUnit()) {
            return;
        }

        this._textSelectionManagerService.refreshSelection(undefined, preserveEditing);
    }

    private _refreshPagePosition() {
        if (this._isEditorRenderUnit()) {
            return;
        }

        this._docPageLayoutService.calculatePagePosition();
    }

    private _recalculateSizeBySkeleton(skeleton: DocumentSkeleton, progress?: IDocumentLayoutProgress | null) {
        const { mainComponent, scene, unitId, components } = this._context;

        const docsComponent = mainComponent as Documents;

        const docBackground = components.get(DOCS_VIEW_KEY.BACKGROUND) as DocBackground;

        const pages = skeleton.getSkeletonData()?.pages;
        if (pages == null) {
            return;
        }

        let width = 0;
        let height = 0;

        const docDataModel = this._context.unit;

        const documentFlavor = docDataModel.getSnapshot().documentStyle.documentFlavor;
        this._syncCanvasBackground(documentFlavor);

        for (let i = 0, len = pages.length; i < len; i++) {
            const page = pages[i];
            let { pageWidth, pageHeight } = page;

            // Mainly for modern mode, because pageHeight will be INFINITY in modern mode.
            if (documentFlavor === DocumentFlavor.MODERN) {
                const modernPageSize = getPageSizeInModernMode(page);

                pageWidth = modernPageSize.pageWidth;
                pageHeight = modernPageSize.pageHeight;
            }

            if (docsComponent.pageLayoutType === PageLayoutType.VERTICAL) {
                height += pageHeight;

                height += docsComponent.pageMarginTop;

                if (i === len - 1) {
                    height += docsComponent.pageMarginTop;
                }

                width = Math.max(width, pageWidth);
            } else if (docsComponent.pageLayoutType === PageLayoutType.HORIZONTAL) {
                width += pageWidth;

                if (i !== len - 1) {
                    width += docsComponent.pageMarginLeft;
                }
                height = Math.max(height, pageHeight);
            }
        }

        const layoutProgress = progress ?? skeleton.getLayoutProgress?.() ?? null;
        if (layoutProgress != null && !layoutProgress.complete && pages.length > 0) {
            const firstPage = pages[0];
            if (documentFlavor === DocumentFlavor.MODERN) {
                this._reservedLayoutHeight = Math.max(
                    this._reservedLayoutHeight,
                    layoutProgress.estimatedHeight + docsComponent.pageMarginTop * 2
                );
            } else if (docsComponent.pageLayoutType === PageLayoutType.VERTICAL) {
                const estimatedHeight = layoutProgress.estimatedPageCount *
                    (firstPage.pageHeight + docsComponent.pageMarginTop) + docsComponent.pageMarginTop;
                this._reservedLayoutHeight = Math.max(this._reservedLayoutHeight, estimatedHeight);
            } else {
                const estimatedWidth = layoutProgress.estimatedPageCount *
                    (firstPage.pageWidth + docsComponent.pageMarginLeft);
                this._reservedLayoutWidth = Math.max(this._reservedLayoutWidth, estimatedWidth);
            }

            if (documentFlavor === DocumentFlavor.MODERN || docsComponent.pageLayoutType === PageLayoutType.VERTICAL) {
                height = Math.max(height, this._reservedLayoutHeight);
            } else {
                width = Math.max(width, this._reservedLayoutWidth);
            }
        } else {
            this._reservedLayoutWidth = width;
            this._reservedLayoutHeight = height;
        }

        docsComponent.resize(width, height);
        docBackground.resize(width, height);

        const editorRenderConfig = this._editorService.getEditorRenderConfig(unitId);

        // REFACTOR: @JOCS show not use scrollBar to indicate it's a Zen Editor.
        if (
            (!editorRenderConfig || editorRenderConfig.scrollBar) &&
            (scene.width !== width || scene.height !== height)
        ) {
            scene.transformByState({ width, height });
        }
    }

    private _syncCanvasBackground(documentFlavor = this._context.unit.getSnapshot().documentStyle.documentFlavor) {
        const editorRenderConfig = this._editorService.getEditorRenderConfig(this._context.unitId);
        const editorBackgroundColor = editorRenderConfig?.canvasStyle.backgroundColor;
        const resolvedBackground = resolveDocRenderBackground({
            documentFlavor,
            canvasColorService: this._context.engine.canvasColorService,
            editorBackgroundColor,
            isEditor: this._isEditorRenderUnit(),
        });
        this._context.engine.getCanvas().getCanvasEle().style.backgroundColor = resolvedBackground.canvasElementBackgroundColor;
        const docBackground = this._context.components.get(DOCS_VIEW_KEY.BACKGROUND) as DocBackground | undefined;
        docBackground?.setFillColors?.(
            resolvedBackground.docBackgroundFillColor,
            resolvedBackground.docBackgroundFillColor,
            resolvedBackground.docBackgroundFillColor,
            resolvedBackground.docBackgroundFillColor
        );
    }

    private _getEditorBackgroundConfig() {
        if (!this._isEditorRenderUnit()) {
            return {};
        }

        const editorBackgroundColor = 'transparent';
        return {
            backgroundFillColor: editorBackgroundColor,
            pageFillColor: editorBackgroundColor,
            pageStrokeColor: editorBackgroundColor,
            marginStrokeColor: editorBackgroundColor,
        };
    }

    private _isEditorRenderUnit(unitId = this._context.unitId) {
        return this._editorService.isEditor(unitId) || isInternalEditorID(unitId);
    }
}

function getPageSizeInModernMode(page: IDocumentSkeletonPage) {
    let { pageWidth, pageHeight } = page;
    const { marginLeft, marginRight, marginTop, marginBottom, skeDrawings, skeTables } = page;

    if (pageWidth === Number.POSITIVE_INFINITY) {
        pageWidth = page.width + marginLeft + marginRight;
    }

    if (pageHeight === Number.POSITIVE_INFINITY) {
        pageHeight = page.height + marginTop + marginBottom;
    }

    // Keep the modern page horizontally anchored to its configured width.
    // Overflow drawings and tables may extend its height, but must not recenter the document.
    for (const drawing of skeDrawings.values()) {
        pageHeight = Math.max(pageHeight, drawing.aTop + drawing.height + marginTop + marginBottom);
    }

    for (const table of skeTables.values()) {
        pageHeight = Math.max(pageHeight, table.top + table.height + marginTop + marginBottom);
    }

    return { pageWidth, pageHeight };
}
