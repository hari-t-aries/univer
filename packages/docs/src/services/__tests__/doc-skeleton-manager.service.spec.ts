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

import {
    ContextService,
    DesktopLogService,
    DOCS_NORMAL_EDITOR_UNIT_ID_KEY,
    DocumentDataModel,
    DocumentFlavor,
    IContextService,
    ILogService,
    Injector,
    IUniverInstanceService,
    LocaleService,
    UniverInstanceService,
    UniverInstanceType,
} from '@univerjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocSkeletonManagerService } from '../doc-skeleton-manager.service';

function createDocument(options?: { documentFlavor?: DocumentFlavor; id?: string }) {
    return new DocumentDataModel({
        id: options?.id ?? 'doc-1',
        body: {
            dataStream: 'Hello\r\n',
            paragraphs: [{ paragraphId: 'p1', startIndex: 5 }],
            sectionBreaks: [{ sectionId: 'section_fixture_126', startIndex: 7 }],
            customRanges: [],
            customDecorations: [],
            customBlocks: [],
            tables: [],
        },
        documentStyle: {
            pageSize: { width: 594, height: 840 },
            documentFlavor: options?.documentFlavor ?? DocumentFlavor.TRADITIONAL,
        },
    });
}

function createService(document: DocumentDataModel) {
    const injector = new Injector();
    injector.add([IContextService, { useClass: ContextService }]);
    injector.add([ILogService, { useClass: DesktopLogService }]);
    injector.add([LocaleService]);
    injector.add([IUniverInstanceService, { useClass: UniverInstanceService }]);
    const univerInstanceService = injector.get(IUniverInstanceService) as UniverInstanceService;
    univerInstanceService.__addUnit(document);

    return injector.createInstance(DocSkeletonManagerService, {
        unit: document,
        unitId: document.getUnitId(),
        type: UniverInstanceType.UNIVER_DOC,
    } as never);
}

describe('DocSkeletonManagerService', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('builds and publishes a document skeleton for the render context document', () => {
        vi.stubGlobal('document', {
            getElementById: () => null,
            getElementsByTagName: () => [{ appendChild: vi.fn() }],
            createElement: () => ({
                id: '',
                style: { cssText: '' },
                textContent: '',
                getBoundingClientRect: () => ({ width: 40, height: 10 }),
                getContext: () => ({
                    font: '',
                    measureText: (content: string) => ({
                        actualBoundingBoxAscent: 8,
                        actualBoundingBoxDescent: 2,
                        width: content.length * 8,
                    }),
                }),
            }),
        });
        const document = createDocument();
        const service = createService(document);

        expect(service.getViewModel().getDataModel().getUnitId()).toBe('doc-1');
        expect(service.getSkeleton()).toBeTruthy();

        const publishedSkeletons: unknown[] = [];
        const subscription = service.currentSkeleton$.subscribe((skeleton) => publishedSkeletons.push(skeleton));
        const skeleton = service.recalculate();

        expect(skeleton).toBe(service.getSkeleton());
        expect(publishedSkeletons).toEqual([skeleton, skeleton]);
        subscription.unsubscribe();
    });

    it.each([
        ['internal editor', createDocument({ id: DOCS_NORMAL_EDITOR_UNIT_ID_KEY, documentFlavor: DocumentFlavor.UNSPECIFIED })],
        ['unspecified document', createDocument({ id: 'unspecified-doc', documentFlavor: DocumentFlavor.UNSPECIFIED })],
    ])('calculates %s synchronously before publishing', (_label, document) => {
        const service = createService(document);

        expect(service.getSkeleton().getSkeletonData()).not.toBeNull();
        expect(service.supportsIncrementalLayout()).toBe(false);
    });

    it.each([
        DocumentFlavor.TRADITIONAL,
        DocumentFlavor.MODERN,
    ])('enables incremental layout for an interactive document flavor: %s', (documentFlavor) => {
        const service = createService(createDocument({ documentFlavor }));

        expect(service.supportsIncrementalLayout()).toBe(true);
        expect(service.getSkeleton().getSkeletonData()).toBeUndefined();
    });

    it('keeps an internal editor synchronous even if its flavor is paginated', () => {
        const service = createService(createDocument({
            id: DOCS_NORMAL_EDITOR_UNIT_ID_KEY,
            documentFlavor: DocumentFlavor.TRADITIONAL,
        }));

        expect(service.supportsIncrementalLayout()).toBe(false);
        expect(service.getSkeleton().getSkeletonData()).not.toBeNull();
    });
});
