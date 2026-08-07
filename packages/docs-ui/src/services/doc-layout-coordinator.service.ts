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

import type { DocumentLayoutReason, DocumentSkeleton, IDocumentLayoutInvalidation, IDocumentLayoutProgress, IDocumentLayoutProtectedPageRange } from '@univerjs/engine-render';
import { Disposable } from '@univerjs/core';
import { DocLayoutSessionStatus, type DocLayoutExecutorService, type IDocLayoutMountIdentity, type IDocLayoutStartOptions, type IDocLayoutStepResult } from '@univerjs/docs';

const FOREGROUND_BUDGET_MS = 8;
const WORKER_FOREGROUND_BUDGET_MS = 32;
const BACKGROUND_BUDGET_MS = 12;
const BACKGROUND_YIELD_MS = 4;
const BACKGROUND_RESUME_DELAY_MS = 4;
const EDIT_BACKGROUND_RESUME_DELAY_MS = 120;
const EDIT_FOREGROUND_PAGE_COUNT = 5;
const EDIT_FOREGROUND_BUDGET_MS = 28;
let docLayoutMountSequence = 0;

interface IInputPendingSchedulingHost {
    scheduling: {
        isInputPending: (options?: { includeContinuous?: boolean }) => boolean;
    };
}

function hasInputPendingScheduling(value: object): value is IInputPendingSchedulingHost {
    if (!('scheduling' in value)) {
        return false;
    }

    const scheduling = value.scheduling;
    return typeof scheduling === 'object' && scheduling != null &&
        'isInputPending' in scheduling && typeof scheduling.isInputPending === 'function';
}

function hasPendingUserInput(): boolean {
    if (typeof navigator === 'undefined') {
        return false;
    }

    return hasInputPendingScheduling(navigator) &&
        navigator.scheduling.isInputPending({ includeContinuous: true });
}

export interface IDocLayoutCoordinatorCallbacks {
    onProgress: (progress: IDocumentLayoutProgress, publication?: IDocLayoutStepResult['publication']) => void;
    onComplete?: (progress: IDocumentLayoutProgress) => void;
    onForegroundReady?: (progress: IDocumentLayoutProgress) => void;
}

interface IScheduledLayoutBase {
    callbacks: IDocLayoutCoordinatorCallbacks;
    backgroundResumeDelayMs: number;
    nextBackgroundDelayMs: number;
    anchorReady: boolean;
}

function getBackgroundResumeDelay(reason: DocumentLayoutReason): number {
    return reason === 'edit' ? EDIT_BACKGROUND_RESUME_DELAY_MS : BACKGROUND_RESUME_DELAY_MS;
}

interface IScheduledMainThreadLayout extends IScheduledLayoutBase {
    executor: 'main-thread';
    skeleton: DocumentLayoutSchedulingSkeleton;
    generation: number;
    foregroundStarted: boolean;
    foregroundBudgetMs: number;
    foregroundElapsedMs: number;
    foregroundPageCount: number;
    foregroundTargetPageCount: number | null;
    waitForAnimationFrame: boolean;
}

export type DocumentLayoutSchedulingSkeleton = Pick<
    DocumentSkeleton,
    'startIncrementalLayout' | 'stepIncrementalLayout' | 'cancelIncrementalLayout'
> & Partial<Pick<DocumentSkeleton, 'publishIncrementalLayoutBacklog'>>;

type DocLayoutSchedulingExecutor = Pick<
    DocLayoutExecutorService,
    'startLayout' | 'stepLayout' | 'publishBacklog' | 'cancelLayout' | 'disposeLayoutMount'
>;

type ExternalLayoutPresentation = Pick<DocumentSkeleton, 'beginExternalLayout' | 'cancelExternalLayout'>;

interface IScheduledWorkerLayout extends IScheduledLayoutBase {
    executor: 'worker';
    unitId: string;
    mountId: string;
    mountEpoch: number;
    viewportEpoch: number;
    skeleton: ExternalLayoutPresentation;
    executorService: DocLayoutSchedulingExecutor;
    options: IDocLayoutStartOptions;
    generation: number | null;
    modelRevision: number | null;
    metricsRevision: number | null;
    onError: (error: unknown) => void;
}

type IScheduledLayout = IScheduledMainThreadLayout | IScheduledWorkerLayout;

/**
 * Cooperative presentation scheduler for interactive document layout.
 *
 * The coordinator owns only timing and cancellation. The selected executor owns
 * layout state; both executors publish the same generation/step contract.
 */
export class DocLayoutCoordinatorService extends Disposable {
    private readonly _mountId = `docs-layout-mount-${++docLayoutMountSequence}`;
    private _mountEpoch = 0;
    private _viewportEpoch = 0;
    private _workerMount: {
        unitId: string;
        executorService: DocLayoutSchedulingExecutor;
        onError: (error: unknown) => void;
        mountEpoch: number;
        viewportEpoch: number;
    } | null = null;

    private _scheduledLayout: IScheduledLayout | null = null;
    private _animationFrameId: number | null = null;
    private _idleCallbackId: number | null = null;
    private _fallbackTimerId: ReturnType<typeof setTimeout> | null = null;

    schedule(
        skeleton: DocumentLayoutSchedulingSkeleton,
        options: {
            reason: DocumentLayoutReason;
            anchor?: number;
            priorityAnchor?: number;
            invalidation?: IDocumentLayoutInvalidation;
            foregroundPageCount?: number;
            foregroundBudgetMs?: number;
            preserveInteractionWindow?: boolean;
        },
        callbacks: IDocLayoutCoordinatorCallbacks
    ): number {
        this.cancel();

        const generation = skeleton.startIncrementalLayout(options);
        const backgroundResumeDelayMs = getBackgroundResumeDelay(options.reason);
        this._scheduledLayout = {
            executor: 'main-thread',
            skeleton,
            generation,
            callbacks,
            backgroundResumeDelayMs,
            nextBackgroundDelayMs: backgroundResumeDelayMs,
            anchorReady: false,
            foregroundStarted: false,
            foregroundBudgetMs: options.foregroundBudgetMs ?? EDIT_FOREGROUND_BUDGET_MS,
            foregroundElapsedMs: 0,
            foregroundPageCount: options.foregroundPageCount ?? EDIT_FOREGROUND_PAGE_COUNT,
            foregroundTargetPageCount: null,
            waitForAnimationFrame: options.reason !== 'edit',
        };
        // The mutation queues its new logical selection in the same task. Edited
        // layouts start in the next zero-delay task, after that logical selection is
        // available, without adding an animation-frame wait to the active-page path.
        // Initial layouts still wait for one frame so the shell can paint first.
        this._scheduleForeground();

        return generation;
    }

    scheduleWorker(
        unitId: string,
        skeleton: ExternalLayoutPresentation,
        executorService: DocLayoutSchedulingExecutor,
        options: IDocLayoutStartOptions,
        protectedPageRange: IDocumentLayoutProtectedPageRange | undefined,
        callbacks: IDocLayoutCoordinatorCallbacks,
        onError: (error: unknown) => void
    ): void {
        this.cancel();
        const previousMount = this._workerMount;
        if (previousMount != null && (
            previousMount.unitId !== unitId ||
            previousMount.executorService !== executorService
        )) {
            previousMount.executorService.disposeLayoutMount({
                unitId: previousMount.unitId,
                mountId: this._mountId,
                mountEpoch: previousMount.mountEpoch,
                viewportEpoch: previousMount.viewportEpoch,
            }).catch(onError);
        }
        if (
            previousMount == null ||
            previousMount.unitId !== unitId ||
            previousMount.executorService !== executorService
        ) {
            this._mountEpoch++;
        }
        const viewportEpoch = ++this._viewportEpoch;
        this._workerMount = {
            unitId,
            executorService,
            onError,
            mountEpoch: this._mountEpoch,
            viewportEpoch,
        };
        skeleton.beginExternalLayout({
            reason: options.reason,
            protectedPageRange,
        });
        const backgroundResumeDelayMs = getBackgroundResumeDelay(options.reason);
        this._scheduledLayout = {
            executor: 'worker',
            unitId,
            mountId: this._mountId,
            mountEpoch: this._mountEpoch,
            viewportEpoch,
            skeleton,
            executorService,
            options,
            generation: null,
            modelRevision: null,
            metricsRevision: null,
            callbacks,
            onError,
            backgroundResumeDelayMs,
            nextBackgroundDelayMs: backgroundResumeDelayMs,
            anchorReady: false,
        };
        // Posting a Worker request is non-blocking, so start the synchronized
        // mutation + anchor-page transaction in the current command turn. Only
        // additional foreground slices cross task boundaries.
        this._runSlice(WORKER_FOREGROUND_BUDGET_MS, false);
    }

    deferBackgroundWork(): void {
        const scheduledLayout = this._scheduledLayout;
        if (scheduledLayout == null || !scheduledLayout.anchorReady) {
            return;
        }

        scheduledLayout.nextBackgroundDelayMs = scheduledLayout.backgroundResumeDelayMs;
        this._cancelCallbacks();
        this._scheduleBackground();
    }

    cancel(): void {
        const scheduledLayout = this._scheduledLayout;
        if (scheduledLayout != null) {
            if (scheduledLayout.executor === 'main-thread') {
                scheduledLayout.skeleton.cancelIncrementalLayout(scheduledLayout.generation);
            } else if (scheduledLayout.generation != null) {
                scheduledLayout.executorService.cancelLayout({
                    unitId: scheduledLayout.unitId,
                    mountId: scheduledLayout.mountId,
                    mountEpoch: scheduledLayout.mountEpoch,
                    viewportEpoch: scheduledLayout.viewportEpoch,
                    generation: scheduledLayout.generation,
                }).catch(scheduledLayout.onError);
            }
            if (scheduledLayout.executor === 'worker') {
                scheduledLayout.skeleton.cancelExternalLayout();
            }
        }
        this._scheduledLayout = null;
        this._cancelCallbacks();
    }

    override dispose(): void {
        this.cancel();
        const workerMount = this._workerMount;
        this._workerMount = null;
        if (workerMount != null) {
            workerMount.executorService.disposeLayoutMount({
                unitId: workerMount.unitId,
                mountId: this._mountId,
                mountEpoch: workerMount.mountEpoch,
                viewportEpoch: workerMount.viewportEpoch,
            }).catch(workerMount.onError);
        }
        super.dispose();
    }

    private _scheduleForeground(): void {
        if (
            this._scheduledLayout == null ||
            this._animationFrameId != null ||
            this._fallbackTimerId != null
        ) {
            return;
        }

        if (this._scheduledLayout.executor === 'worker') {
            // Worker computation cannot block input on the main thread. Advance the
            // priority page across zero-delay task boundaries instead of paying one
            // animation frame per RPC slice; each response still yields to queued
            // input before the next request, while the caret page can converge in a
            // single visual frame.
            this._fallbackTimerId = setTimeout(() => {
                this._fallbackTimerId = null;
                this._runSlice(WORKER_FOREGROUND_BUDGET_MS, false);
            }, 0);
            return;
        }

        const scheduledLayout = this._scheduledLayout;
        if (scheduledLayout.foregroundStarted || !scheduledLayout.waitForAnimationFrame) {
            this._fallbackTimerId = setTimeout(() => {
                this._fallbackTimerId = null;
                if (this._scheduledLayout !== scheduledLayout) {
                    return;
                }
                scheduledLayout.foregroundStarted = true;
                this._runSlice(FOREGROUND_BUDGET_MS, false);
            }, 0);
            return;
        }

        if (typeof requestAnimationFrame === 'function') {
            this._animationFrameId = requestAnimationFrame(() => {
                this._animationFrameId = null;
                if (this._scheduledLayout !== scheduledLayout) {
                    return;
                }
                scheduledLayout.foregroundStarted = true;
                this._runSlice(FOREGROUND_BUDGET_MS, false);
            });
            return;
        }

        this._fallbackTimerId = setTimeout(() => {
            this._fallbackTimerId = null;
            if (this._scheduledLayout !== scheduledLayout) {
                return;
            }
            scheduledLayout.foregroundStarted = true;
            this._runSlice(FOREGROUND_BUDGET_MS, false);
        }, 0);
    }

    private _scheduleBackground(): void {
        if (this._scheduledLayout == null || this._idleCallbackId != null || this._fallbackTimerId != null) {
            return;
        }

        // Always cross a timer boundary before requesting more idle work. Chaining
        // requestIdleCallback directly can consume every idle period while a long
        // document is opening, leaving input and browser tasks with no useful gap.
        const delay = this._scheduledLayout.nextBackgroundDelayMs;
        this._scheduledLayout.nextBackgroundDelayMs = BACKGROUND_YIELD_MS;
        this._fallbackTimerId = setTimeout(() => {
            this._fallbackTimerId = null;
            if (this._scheduledLayout == null) {
                return;
            }

            if (typeof requestIdleCallback === 'function') {
                this._idleCallbackId = requestIdleCallback((deadline) => {
                    this._idleCallbackId = null;
                    if (hasPendingUserInput()) {
                        this._scheduleBackground();
                        return;
                    }

                    const availableTime = deadline.timeRemaining();
                    const budget = availableTime > 0
                        ? Math.min(BACKGROUND_BUDGET_MS, Math.max(1, availableTime))
                        : FOREGROUND_BUDGET_MS;
                    this._runSlice(budget, true);
                });
                return;
            }

            this._runSlice(FOREGROUND_BUDGET_MS, true);
        }, delay);
    }

    private _runSlice(budgetMs: number, publishOneBacklogPage: boolean): void {
        const scheduledLayout = this._scheduledLayout;
        if (scheduledLayout == null) {
            return;
        }

        if (scheduledLayout.executor === 'worker') {
            this._runWorkerSlice(scheduledLayout, budgetMs, publishOneBacklogPage).catch((error: unknown) => {
                if (this._scheduledLayout !== scheduledLayout) {
                    return;
                }
                this._scheduledLayout = null;
                this._cancelCallbacks();
                scheduledLayout.onError(error);
            });
            return;
        }

        const foregroundStepStartedAt = performance.now();
        const progress = scheduledLayout.skeleton.stepIncrementalLayout(scheduledLayout.generation, budgetMs);
        scheduledLayout.foregroundElapsedMs += performance.now() - foregroundStepStartedAt;
        if (this._scheduledLayout !== scheduledLayout || progress.cancelled) {
            return;
        }

        scheduledLayout.anchorReady = progress.anchorReady;
        scheduledLayout.callbacks.onProgress(progress);
        if (progress.complete) {
            this._scheduledLayout = null;
            scheduledLayout.callbacks.onComplete?.(progress);
            return;
        }

        if (scheduledLayout.callbacks.onForegroundReady != null) {
            if (progress.didPublishAnchor && scheduledLayout.foregroundTargetPageCount == null) {
                scheduledLayout.foregroundTargetPageCount = progress.publishedPageCount +
                    Math.max(0, scheduledLayout.foregroundPageCount - 1);
            }
            const foregroundTargetPageCount = scheduledLayout.foregroundTargetPageCount;
            if (foregroundTargetPageCount != null) {
                const foregroundReady = progress.publishedPageCount >= foregroundTargetPageCount ||
                    scheduledLayout.foregroundElapsedMs >= scheduledLayout.foregroundBudgetMs;
                if (foregroundReady) {
                    // TODO(@ai-review): Confirm the 28 ms soft budget still preserves the active page when one table or paragraph block alone exceeds the budget.
                    this._scheduledLayout = null;
                    scheduledLayout.skeleton.cancelIncrementalLayout(scheduledLayout.generation);
                    this._cancelCallbacks();
                    scheduledLayout.callbacks.onForegroundReady(progress);
                    return;
                }

                this._scheduleForeground();
                return;
            }
        }

        if (
            publishOneBacklogPage &&
            progress.didPublish &&
            !hasPendingUserInput() &&
            typeof scheduledLayout.skeleton.publishIncrementalLayoutBacklog === 'function'
        ) {
            const backlogProgress = scheduledLayout.skeleton.publishIncrementalLayoutBacklog(
                scheduledLayout.generation
            );
            if (this._scheduledLayout !== scheduledLayout || backlogProgress.cancelled) {
                return;
            }
            if (backlogProgress.didPublish) {
                scheduledLayout.anchorReady = backlogProgress.anchorReady;
                scheduledLayout.callbacks.onProgress(backlogProgress);
            }
            if (backlogProgress.complete) {
                this._scheduledLayout = null;
                scheduledLayout.callbacks.onComplete?.(backlogProgress);
                return;
            }
        }

        if (scheduledLayout.anchorReady) {
            this._scheduleBackground();
        } else {
            this._scheduleForeground();
        }
    }

    private async _runWorkerSlice(
        scheduledLayout: IScheduledWorkerLayout,
        budgetMs: number,
        publishOneBacklogPage: boolean
    ): Promise<void> {
        if (scheduledLayout.generation == null) {
            const startResult = await scheduledLayout.executorService.startLayout(
                this._getWorkerIdentity(scheduledLayout),
                scheduledLayout.options,
                budgetMs
            );
            if (this._scheduledLayout !== scheduledLayout) {
                if (startResult?.status === DocLayoutSessionStatus.ACCEPTED) {
                    await scheduledLayout.executorService.cancelLayout({
                        unitId: startResult.step.unitId,
                        mountId: startResult.step.mountId,
                        mountEpoch: startResult.step.mountEpoch,
                        viewportEpoch: startResult.step.viewportEpoch,
                        generation: startResult.step.progress.generation,
                    });
                }
                return;
            }
            if (startResult?.status !== DocLayoutSessionStatus.ACCEPTED) {
                throw new Error('The document layout Worker could not start a synchronized session.');
            }
            this._assertWorkerResultIdentity(scheduledLayout, startResult.step);
            scheduledLayout.generation = startResult.step.progress.generation;
            scheduledLayout.modelRevision = startResult.step.modelRevision;
            scheduledLayout.metricsRevision = startResult.step.metricsRevision;
            if (startResult.step.progress.cancelled) {
                return;
            }
            this._publishWorkerResult(scheduledLayout, startResult.step);
            if (startResult.step.progress.complete || scheduledLayout.anchorReady) {
                if (!startResult.step.progress.complete) {
                    this._scheduleBackground();
                }
                return;
            }
        }

        const result = await scheduledLayout.executorService.stepLayout({
            ...this._getWorkerIdentity(scheduledLayout),
            generation: scheduledLayout.generation,
            budgetMs,
        });
        this._assertWorkerResultIdentity(scheduledLayout, result);
        if (result.modelRevision !== scheduledLayout.modelRevision) {
            throw new Error('The document layout Worker returned a stale model revision.');
        }
        if (result.metricsRevision !== scheduledLayout.metricsRevision) {
            throw new Error('The document layout Worker returned stale Custom Block metrics.');
        }
        if (this._scheduledLayout !== scheduledLayout || result.progress.cancelled) {
            return;
        }

        this._publishWorkerResult(scheduledLayout, result);
        if (result.progress.complete) {
            return;
        }

        if (publishOneBacklogPage && result.progress.didPublish && !hasPendingUserInput()) {
            const backlogResult = await scheduledLayout.executorService.publishBacklog({
                ...this._getWorkerIdentity(scheduledLayout),
                generation: scheduledLayout.generation,
            });
            this._assertWorkerResultIdentity(scheduledLayout, backlogResult);
            if (backlogResult.modelRevision !== scheduledLayout.modelRevision) {
                throw new Error('The document layout Worker returned a stale backlog revision.');
            }
            if (backlogResult.metricsRevision !== scheduledLayout.metricsRevision) {
                throw new Error('The document layout Worker returned stale backlog Custom Block metrics.');
            }
            if (this._scheduledLayout !== scheduledLayout || backlogResult.progress.cancelled) {
                return;
            }
            if (backlogResult.progress.didPublish) {
                this._publishWorkerResult(scheduledLayout, backlogResult);
            }
            if (backlogResult.progress.complete) {
                return;
            }
        }

        if (scheduledLayout.anchorReady) {
            this._scheduleBackground();
        } else {
            this._scheduleForeground();
        }
    }

    private _publishWorkerResult(
        scheduledLayout: IScheduledWorkerLayout,
        result: IDocLayoutStepResult
    ): void {
        scheduledLayout.anchorReady = result.progress.anchorReady;
        scheduledLayout.callbacks.onProgress(result.progress, result.publication);
        if (result.progress.complete) {
            this._scheduledLayout = null;
            scheduledLayout.callbacks.onComplete?.(result.progress);
        }
    }

    private _getWorkerIdentity(scheduledLayout: IScheduledWorkerLayout): IDocLayoutMountIdentity {
        return {
            unitId: scheduledLayout.unitId,
            mountId: scheduledLayout.mountId,
            mountEpoch: scheduledLayout.mountEpoch,
            viewportEpoch: scheduledLayout.viewportEpoch,
        };
    }

    private _assertWorkerResultIdentity(
        scheduledLayout: IScheduledWorkerLayout,
        result: IDocLayoutStepResult
    ): void {
        if (
            result.unitId !== scheduledLayout.unitId ||
            result.mountId !== scheduledLayout.mountId ||
            result.mountEpoch !== scheduledLayout.mountEpoch ||
            result.viewportEpoch !== scheduledLayout.viewportEpoch ||
            (scheduledLayout.generation != null && result.progress.generation !== scheduledLayout.generation)
        ) {
            throw new Error('The document layout Worker returned a stale publication identity.');
        }
    }

    private _cancelCallbacks(): void {
        if (this._animationFrameId != null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this._animationFrameId);
        }
        if (this._idleCallbackId != null && typeof cancelIdleCallback === 'function') {
            cancelIdleCallback(this._idleCallbackId);
        }
        if (this._fallbackTimerId != null) {
            clearTimeout(this._fallbackTimerId);
        }

        this._animationFrameId = null;
        this._idleCallbackId = null;
        this._fallbackTimerId = null;
    }
}
