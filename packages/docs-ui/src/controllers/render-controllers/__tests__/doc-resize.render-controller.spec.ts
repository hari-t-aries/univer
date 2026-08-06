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

import { describe, expect, it } from 'vitest';
import { hasRenderableDocSkeleton } from '../doc-resize.render-controller';

describe('DocResizeRenderController', () => {
    it('keeps the default document geometry hidden until incremental layout publishes', () => {
        expect(hasRenderableDocSkeleton(undefined)).toBe(false);
        expect(hasRenderableDocSkeleton({
            getSkeleton: () => ({ getSkeletonData: () => null }),
        })).toBe(false);
        expect(hasRenderableDocSkeleton({
            getSkeleton: () => ({ getSkeletonData: () => ({ pages: [] }) }),
        })).toBe(false);
        expect(hasRenderableDocSkeleton({
            getSkeleton: () => ({ getSkeletonData: () => ({ pages: [{}] }) }),
        })).toBe(true);
    });
});
