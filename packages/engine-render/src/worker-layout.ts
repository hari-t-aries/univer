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

import type { DocumentDataModel, LocaleService, Nullable } from '@univerjs/core';
import type { IDocumentSkeletonPage } from './basics/i-document-skeleton-cached';
import type {
    IDocumentSkeletonPagePatch,
} from './components/docs/layout/document-layout-page-patch';
import type {
    IDocumentLayoutGeometryPublication,
    IDocumentLayoutPagePublication,
} from './components/docs/layout/document-layout-publication';
import type { DocumentLayoutReason, IDocumentLayoutInvalidation, IDocumentLayoutProgress } from './components/docs/layout/document-layout-types';
import { Disposable } from '@univerjs/core';
import { DocumentSkeleton } from './components/docs/layout/doc-skeleton';
import {
    hydrateDocumentSkeletonPage,
    serializeDocumentSkeletonContinuousBlock,
    serializeDocumentSkeletonPage,
} from './components/docs/layout/document-layout-page-patch';
import { DocumentViewModel } from './components/docs/view-model/document-view-model';

export interface IDocumentLayoutSessionStartOptions {
    reason?: DocumentLayoutReason;
    anchor?: number;
    invalidation?: IDocumentLayoutInvalidation;
}

export interface IDocumentLayoutStepResult {
    progress: IDocumentLayoutProgress;
    publication: IDocumentLayoutGeometryPublication | null;
}

/**
 * Worker-safe owner of the document view model and incremental layout state.
 * Scheduling, transport, presentation and model revision ordering belong to callers.
 */
export class DocumentLayoutSession extends Disposable {
    private readonly _viewModel: DocumentViewModel;
    private readonly _skeleton: DocumentSkeleton;
    private _lastPublishedPageCount = 0;
    private _continuousPageSnapshot: IDocumentSkeletonPagePatch | null = null;
    private _continuousReplacementOffset: number | undefined;

    constructor(dataModel: DocumentDataModel, localeService: LocaleService) {
        super();
        this._viewModel = new DocumentViewModel(dataModel);
        this._skeleton = DocumentSkeleton.create(this._viewModel, localeService);
    }

    start(options?: IDocumentLayoutSessionStartOptions): number {
        this._lastPublishedPageCount = 0;
        if (options?.reason !== 'edit') {
            this._continuousPageSnapshot = null;
        }
        this._continuousReplacementOffset = options?.reason === 'edit'
            ? options.invalidation?.oldStart ?? options.anchor
            : undefined;
        return this._skeleton.startIncrementalLayout(options);
    }

    step(generation: number, budgetMs = 8): IDocumentLayoutStepResult {
        return this._collectPublications(this._skeleton.stepIncrementalLayout(generation, budgetMs));
    }

    publishBacklog(generation: number): IDocumentLayoutStepResult {
        return this._collectPublications(this._skeleton.publishIncrementalLayoutBacklog(generation));
    }

    cancel(generation?: number): void {
        this._skeleton.cancelIncrementalLayout(generation);
    }

    resetDataModel(dataModel: DocumentDataModel): void {
        this.cancel();
        this._viewModel.reset(dataModel);
        this._skeleton.makeDirty(true);
        this._lastPublishedPageCount = 0;
        this._continuousReplacementOffset = undefined;
    }

    getProgress(): Nullable<IDocumentLayoutProgress> {
        return this._skeleton.getLayoutProgress();
    }

    static hydratePage(publication: IDocumentLayoutPagePublication): IDocumentSkeletonPage {
        return hydrateDocumentSkeletonPage(publication.page);
    }

    override dispose(): void {
        this._skeleton.dispose();
        super.dispose();
    }

    private _collectPublications(progress: IDocumentLayoutProgress): IDocumentLayoutStepResult {
        if (!progress.didPublish) {
            return { progress, publication: null };
        }

        const skeletonData = this._skeleton.getSkeletonData();
        if (skeletonData == null) {
            throw new Error('Document layout reported a publication without skeleton data.');
        }

        const resources = {
            skeHeaders: [...skeletonData.skeHeaders].map(([segmentId, pagesByWidth]) => [
                segmentId,
                [...pagesByWidth].map(([width, page]) => [width, serializeDocumentSkeletonPage(page)]),
            ]),
            skeFooters: [...skeletonData.skeFooters].map(([segmentId, pagesByWidth]) => [
                segmentId,
                [...pagesByWidth].map(([width, page]) => [width, serializeDocumentSkeletonPage(page)]),
            ]),
        } satisfies Pick<IDocumentLayoutGeometryPublication, 'skeHeaders' | 'skeFooters'>;

        if (progress.mode === 'continuous') {
            const page = skeletonData.pages[0];
            if (page == null) {
                throw new Error('Continuous document layout reported a publication without a logical page.');
            }
            const { block, snapshot } = serializeDocumentSkeletonContinuousBlock(
                page,
                this._continuousPageSnapshot,
                this._continuousReplacementOffset
            );
            this._continuousPageSnapshot = snapshot;
            this._continuousReplacementOffset = undefined;
            return {
                progress,
                publication: {
                    kind: 'block',
                    left: skeletonData.left,
                    top: skeletonData.top,
                    st: skeletonData.st,
                    ed: skeletonData.ed,
                    block,
                    ...resources,
                },
            };
        }

        const startPageIndex = progress.complete || progress.didPublishAnchor
            ? 0
            : this._lastPublishedPageCount;
        const endPageIndex = progress.publishedPageCount;
        const pages = skeletonData.pages
            .slice(startPageIndex, endPageIndex)
            .map((page, offset): IDocumentLayoutPagePublication => ({
                pageIndex: startPageIndex + offset,
                page: serializeDocumentSkeletonPage(page),
            }));
        this._lastPublishedPageCount = Math.max(this._lastPublishedPageCount, endPageIndex);

        return {
            progress,
            publication: {
                kind: 'page',
                left: skeletonData.left,
                top: skeletonData.top,
                st: skeletonData.st,
                ed: skeletonData.ed,
                pages,
                ...resources,
            },
        };
    }
}
