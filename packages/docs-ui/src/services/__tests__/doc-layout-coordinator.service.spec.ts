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

import type { IDocumentLayoutProgress } from '@univerjs/engine-render';
import { DocLayoutSessionStatus, type IDocLayoutMountIdentity, type IDocLayoutStartResult } from '@univerjs/docs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocLayoutCoordinatorService, type DocumentLayoutSchedulingSkeleton } from '../doc-layout-coordinator.service';

function createProgress(overrides: Partial<IDocumentLayoutProgress>): IDocumentLayoutProgress {
    return {
        generation: 1,
        publicationRevision: 0,
        didPublish: false,
        didPublishAnchor: false,
        publishedPageCount: 0,
        reason: 'edit',
        mode: 'paginated',
        complete: false,
        cancelled: false,
        anchorReady: false,
        laidOutThrough: 0,
        pageCount: 1,
        processedBlockCount: 1,
        totalBlockCount: 10,
        estimatedPageCount: 1,
        estimatedHeight: 800,
        elapsedTime: 1,
        maxBlockDuration: 1,
        ...overrides,
    };
}

describe('DocLayoutCoordinatorService', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
            window.setTimeout(() => callback(performance.now()), 0));
        vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
        vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) =>
            window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 0));
        vi.stubGlobal('cancelIdleCallback', (id: number) => window.clearTimeout(id));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('uses foreground slices until the anchor is ready and then finishes in idle slices', () => {
        const steps = [
            createProgress({ anchorReady: false }),
            createProgress({ anchorReady: true, laidOutThrough: 40 }),
            createProgress({ anchorReady: true, laidOutThrough: 100, complete: true }),
        ];
        const skeleton = {
            startIncrementalLayout: vi.fn(() => 1),
            stepIncrementalLayout: vi.fn(() => steps.shift()!),
            cancelIncrementalLayout: vi.fn(),
        } satisfies DocumentLayoutSchedulingSkeleton;
        const onProgress = vi.fn();
        const onComplete = vi.fn();
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.schedule(skeleton, { reason: 'edit', anchor: 30 }, { onProgress, onComplete });
        vi.runAllTimers();

        expect(skeleton.stepIncrementalLayout).toHaveBeenCalledTimes(3);
        expect(onProgress).toHaveBeenCalledTimes(3);
        expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ complete: true }));
        coordinator.dispose();
    });

    it('continues an edited active page across zero-delay tasks without waiting for animation frames', () => {
        const requestAnimationFrameSpy = vi.fn((callback: FrameRequestCallback) =>
            window.setTimeout(() => callback(performance.now()), 0));
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameSpy);
        const steps = [
            createProgress({ anchorReady: false, laidOutThrough: 10 }),
            createProgress({ anchorReady: false, laidOutThrough: 20 }),
            createProgress({ anchorReady: true, laidOutThrough: 40, complete: true }),
        ];
        const skeleton = {
            startIncrementalLayout: vi.fn(() => 1),
            stepIncrementalLayout: vi.fn(() => steps.shift()!),
            cancelIncrementalLayout: vi.fn(),
        } satisfies DocumentLayoutSchedulingSkeleton;
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.schedule(skeleton, { reason: 'edit', anchor: 30 }, { onProgress: vi.fn() });
        vi.runAllTimers();

        expect(skeleton.stepIncrementalLayout).toHaveBeenCalledTimes(3);
        expect(requestAnimationFrameSpy).not.toHaveBeenCalled();
        coordinator.dispose();
    });

    it('lets the shell paint once before starting an initial layout', () => {
        const requestAnimationFrameSpy = vi.fn((callback: FrameRequestCallback) =>
            window.setTimeout(() => callback(performance.now()), 0));
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameSpy);
        const skeleton = {
            startIncrementalLayout: vi.fn(() => 1),
            stepIncrementalLayout: vi.fn(() => createProgress({ reason: 'initial', complete: true, anchorReady: true })),
            cancelIncrementalLayout: vi.fn(),
        } satisfies DocumentLayoutSchedulingSkeleton;
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.schedule(skeleton, { reason: 'initial' }, { onProgress: vi.fn() });
        vi.runAllTimers();

        expect(requestAnimationFrameSpy).toHaveBeenCalledTimes(1);
        coordinator.dispose();
    });

    it('keeps a bounded interaction window on the main thread before handing off the tail', () => {
        const steps = [
            createProgress({
                anchorReady: true,
                didPublish: true,
                didPublishAnchor: true,
                publishedPageCount: 3,
                pageCount: 20,
            }),
            createProgress({
                anchorReady: true,
                didPublish: true,
                publishedPageCount: 4,
                pageCount: 20,
            }),
            createProgress({
                anchorReady: true,
                didPublish: true,
                publishedPageCount: 5,
                pageCount: 20,
            }),
            createProgress({
                anchorReady: true,
                didPublish: true,
                publishedPageCount: 7,
                pageCount: 20,
            }),
        ];
        const skeleton = {
            startIncrementalLayout: vi.fn(() => 1),
            stepIncrementalLayout: vi.fn(() => steps.shift()!),
            cancelIncrementalLayout: vi.fn(),
        } satisfies DocumentLayoutSchedulingSkeleton;
        const onForegroundReady = vi.fn();
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.schedule(skeleton, {
            reason: 'edit',
            anchor: 30,
            foregroundPageCount: 5,
            foregroundBudgetMs: 1_000,
        }, {
            onProgress: vi.fn(),
            onForegroundReady,
        });
        vi.runAllTimers();

        expect(skeleton.stepIncrementalLayout).toHaveBeenCalledTimes(4);
        expect(onForegroundReady).toHaveBeenCalledTimes(1);
        expect(onForegroundReady).toHaveBeenCalledWith(expect.objectContaining({ publishedPageCount: 7 }));
        coordinator.dispose();
    });

    it('cancels the previous generation when a new edit is scheduled', () => {
        const skeleton = {
            startIncrementalLayout: vi.fn()
                .mockReturnValueOnce(1)
                .mockReturnValueOnce(2),
            stepIncrementalLayout: vi.fn()
                .mockReturnValueOnce(createProgress({ generation: 1 }))
                .mockReturnValueOnce(createProgress({ generation: 2, complete: true, anchorReady: true })),
            cancelIncrementalLayout: vi.fn(),
        } satisfies DocumentLayoutSchedulingSkeleton;
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.schedule(skeleton, { reason: 'edit', anchor: 10 }, { onProgress: vi.fn() });
        coordinator.schedule(skeleton, { reason: 'edit', anchor: 11 }, { onProgress: vi.fn() });

        expect(skeleton.cancelIncrementalLayout).toHaveBeenCalledWith(1);
        vi.runAllTimers();
        expect(skeleton.stepIncrementalLayout).toHaveBeenCalledWith(2, 8);
        coordinator.dispose();
    });

    it('crosses a timer boundary before chaining background idle work', () => {
        const requestIdle = vi.fn((callback: IdleRequestCallback) =>
            window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 0));
        vi.stubGlobal('requestIdleCallback', requestIdle);
        const skeleton = {
            startIncrementalLayout: vi.fn(() => 1),
            stepIncrementalLayout: vi.fn()
                .mockReturnValueOnce(createProgress({ anchorReady: true }))
                .mockReturnValueOnce(createProgress({ anchorReady: true, complete: true })),
            cancelIncrementalLayout: vi.fn(),
        } satisfies DocumentLayoutSchedulingSkeleton;
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.schedule(skeleton, { reason: 'initial' }, { onProgress: vi.fn() });

        expect(requestIdle).not.toHaveBeenCalled();
        vi.advanceTimersByTime(3);
        expect(requestIdle).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(requestIdle).toHaveBeenCalledTimes(1);

        vi.runAllTimers();
        coordinator.dispose();
    });

    it('publishes one already-computed backlog page per background slice', () => {
        const skeleton = {
            startIncrementalLayout: vi.fn(() => 1),
            stepIncrementalLayout: vi.fn()
                .mockReturnValueOnce(createProgress({
                    anchorReady: true,
                    didPublish: true,
                    publishedPageCount: 1,
                }))
                .mockReturnValueOnce(createProgress({
                    anchorReady: true,
                    didPublish: true,
                    publishedPageCount: 2,
                }))
                .mockReturnValueOnce(createProgress({
                    anchorReady: true,
                    complete: true,
                    didPublish: true,
                    publishedPageCount: 4,
                })),
            publishIncrementalLayoutBacklog: vi.fn(() => createProgress({
                anchorReady: true,
                didPublish: true,
                publishedPageCount: 3,
            })),
            cancelIncrementalLayout: vi.fn(),
        } satisfies DocumentLayoutSchedulingSkeleton;
        const publications: number[] = [];
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.schedule(skeleton, { reason: 'initial' }, {
            onProgress: (progress) => publications.push(progress.publishedPageCount),
        });
        vi.runAllTimers();

        expect(publications).toEqual([1, 2, 3, 4]);
        expect(skeleton.publishIncrementalLayoutBacklog).toHaveBeenCalledTimes(1);
        coordinator.dispose();
    });

    it('resumes an edited document tail after the input quiet period', () => {
        const requestIdle = vi.fn((callback: IdleRequestCallback) =>
            window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 0));
        vi.stubGlobal('requestIdleCallback', requestIdle);
        const skeleton = {
            startIncrementalLayout: vi.fn(() => 1),
            stepIncrementalLayout: vi.fn()
                .mockReturnValueOnce(createProgress({ anchorReady: true }))
                .mockReturnValueOnce(createProgress({ anchorReady: true, complete: true })),
            cancelIncrementalLayout: vi.fn(),
        } satisfies DocumentLayoutSchedulingSkeleton;
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.schedule(skeleton, { reason: 'edit', anchor: 100 }, { onProgress: vi.fn() });

        vi.advanceTimersByTime(119);
        expect(requestIdle).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(requestIdle).toHaveBeenCalledTimes(1);

        vi.runAllTimers();
        coordinator.dispose();
    });

    it('defers an active background tail when the user interacts', () => {
        const requestIdle = vi.fn((callback: IdleRequestCallback) =>
            window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 0));
        vi.stubGlobal('requestIdleCallback', requestIdle);
        const skeleton = {
            startIncrementalLayout: vi.fn(() => 1),
            stepIncrementalLayout: vi.fn()
                .mockReturnValueOnce(createProgress({ anchorReady: true }))
                .mockReturnValueOnce(createProgress({ anchorReady: true, complete: true })),
            cancelIncrementalLayout: vi.fn(),
        } satisfies DocumentLayoutSchedulingSkeleton;
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.schedule(skeleton, { reason: 'initial' }, { onProgress: vi.fn() });
        coordinator.deferBackgroundWork();

        vi.advanceTimersByTime(3);
        expect(requestIdle).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(requestIdle).toHaveBeenCalledTimes(1);

        vi.runAllTimers();
        coordinator.dispose();
    });

    it('keeps an external presentation barrier until Worker pages are published', async () => {
        const requestAnimationFrameSpy = vi.fn((callback: FrameRequestCallback) =>
            window.setTimeout(() => callback(performance.now()), 0));
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameSpy);
        const firstProgress = createProgress({
            generation: 7,
            didPublish: true,
            anchorReady: true,
            didPublishAnchor: true,
            publishedPageCount: 1,
        });
        const progress = [
            createProgress({
                generation: 7,
                didPublish: true,
                anchorReady: true,
                complete: true,
                publishedPageCount: 2,
                pageCount: 2,
            }),
        ];
        let identity: IDocLayoutMountIdentity = {
            unitId: 'doc-1',
            mountId: '',
            mountEpoch: 0,
            viewportEpoch: 0,
        };
        const executorService = {
            startLayout: vi.fn(async (requestIdentity: IDocLayoutMountIdentity): Promise<IDocLayoutStartResult> => {
                identity = requestIdentity;
                return {
                    status: DocLayoutSessionStatus.ACCEPTED,
                    step: {
                        ...requestIdentity,
                        progress: firstProgress,
                        publication: null,
                        modelRevision: 3,
                        metricsRevision: 5,
                    },
                };
            }),
            stepLayout: vi.fn(async () => ({
                ...identity,
                progress: progress.shift()!,
                publication: null,
                modelRevision: 3,
                metricsRevision: 5,
            })),
            publishBacklog: vi.fn(async () => ({
                ...identity,
                progress: createProgress({ cancelled: true }),
                publication: null,
                modelRevision: 3,
                metricsRevision: 5,
            })),
            cancelLayout: vi.fn(async () => {}),
            disposeLayoutMount: vi.fn(async () => {}),
        };
        const skeleton = {
            beginExternalLayout: vi.fn(),
            cancelExternalLayout: vi.fn(),
        };
        const onProgress = vi.fn();
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.scheduleWorker(
            'doc-1',
            skeleton,
            executorService,
            { reason: 'edit', anchor: 12 },
            undefined,
            { onProgress },
            vi.fn()
        );

        expect(skeleton.beginExternalLayout).toHaveBeenCalledWith({
            reason: 'edit',
            protectedPageRange: undefined,
        });
        await vi.runAllTimersAsync();
        expect(executorService.startLayout).toHaveBeenCalledTimes(1);
        expect(executorService.startLayout).toHaveBeenCalledWith(
            {
                unitId: 'doc-1',
                mountId: expect.stringMatching(/^docs-layout-mount-/),
                mountEpoch: 1,
                viewportEpoch: 1,
            },
            { reason: 'edit', anchor: 12 },
            32
        );
        expect(executorService.stepLayout).toHaveBeenCalledTimes(1);
        expect(requestAnimationFrameSpy).not.toHaveBeenCalled();
        expect(onProgress).toHaveBeenCalledTimes(2);
        expect(skeleton.cancelExternalLayout).not.toHaveBeenCalled();
        coordinator.dispose();
        expect(executorService.disposeLayoutMount).toHaveBeenCalledWith({
            unitId: 'doc-1',
            mountId: expect.stringMatching(/^docs-layout-mount-/),
            mountEpoch: 1,
            viewportEpoch: 1,
        });
    });

    it('ignores a late Worker start result after the mounted document is disposed', async () => {
        let resolveStart: (result: IDocLayoutStartResult) => void = () => {};
        let startIdentity: IDocLayoutMountIdentity = {
            unitId: 'doc-late',
            mountId: '',
            mountEpoch: 0,
            viewportEpoch: 0,
        };
        const executorService = {
            startLayout: vi.fn((requestIdentity: IDocLayoutMountIdentity) => {
                startIdentity = requestIdentity;
                return new Promise<IDocLayoutStartResult>((resolve) => {
                    resolveStart = resolve;
                });
            }),
            stepLayout: vi.fn(),
            publishBacklog: vi.fn(),
            cancelLayout: vi.fn(async () => {}),
            disposeLayoutMount: vi.fn(async () => {}),
        };
        const skeleton = {
            beginExternalLayout: vi.fn(),
            cancelExternalLayout: vi.fn(),
        };
        const onProgress = vi.fn();
        const coordinator = new DocLayoutCoordinatorService();

        coordinator.scheduleWorker(
            'doc-late',
            skeleton,
            executorService,
            { reason: 'initial' },
            undefined,
            { onProgress },
            vi.fn()
        );
        coordinator.dispose();
        resolveStart({
            status: DocLayoutSessionStatus.ACCEPTED,
            step: {
                ...startIdentity,
                progress: createProgress({ generation: 9, didPublish: true, anchorReady: true }),
                publication: null,
                modelRevision: 0,
                metricsRevision: 1,
            },
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(onProgress).not.toHaveBeenCalled();
        expect(skeleton.cancelExternalLayout).toHaveBeenCalledTimes(1);
        expect(executorService.disposeLayoutMount).toHaveBeenCalledWith(startIdentity);
        expect(executorService.cancelLayout).toHaveBeenCalledWith({
            ...startIdentity,
            generation: 9,
        });
    });
});
