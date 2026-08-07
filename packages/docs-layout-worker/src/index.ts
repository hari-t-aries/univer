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

import type {
    IDocLayoutCancelRequest,
    IDocLayoutCreateSessionRequest,
    IDocLayoutDisposeMountRequest,
    IDocLayoutDisposeSessionRequest,
    IDocLayoutExecutor,
    IDocLayoutStartRequest,
    IDocLayoutStartResult,
    IDocLayoutStepRequest,
    IDocLayoutStepResult,
} from '@univerjs/docs/layout-executor';
import type { IMessageProtocol } from '@univerjs/rpc';
import type {
    IDocsLayoutWorkerCapabilities,
    IDocsLayoutWorkerRuntime,
} from './protocol';
import { DependentOn, Disposable, Inject, Injector, Plugin } from '@univerjs/core';
import { UniverDocsPlugin } from '@univerjs/docs';
import {
    DocLayoutExecutorService,
    DocLayoutExecutorType,
} from '@univerjs/docs/layout-executor';
import { FontCache } from '@univerjs/engine-render';
import { ChannelService, toModule } from '@univerjs/rpc';
import { Observable, shareReplay } from 'rxjs';
import pkg from '../package.json';
import {
    DOCS_LAYOUT_WORKER_CHANNEL,
    DOCS_LAYOUT_WORKER_PROTOCOL_VERSION,
} from './protocol';

const FONT_METRICS_TOLERANCE = 1;

export class DocsLayoutWorkerCapabilityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DocsLayoutWorkerCapabilityError';
    }
}

function createDocsLayoutWorkerMessageProtocol(worker: Worker): IMessageProtocol {
    return {
        send(message: unknown): void {
            worker.postMessage(message);
        },
        onMessage: new Observable<unknown>((subscriber) => {
            const handler = (event: MessageEvent) => subscriber.next(event.data);
            worker.addEventListener('message', handler);
            return () => worker.removeEventListener('message', handler);
        }).pipe(shareReplay({ bufferSize: 1, refCount: true })),
    };
}

export interface IUniverDocsLayoutWorkerConfig {
    workerFactory: () => Worker;
}

export class DocsLayoutWorkerClientService extends Disposable implements IDocLayoutExecutor {
    readonly type = DocLayoutExecutorType.WORKER;
    private readonly _channelService: ChannelService;
    private readonly _runtime: IDocsLayoutWorkerRuntime;
    private readonly _initialization: Promise<void>;

    constructor(worker: Worker) {
        super();
        this._channelService = new ChannelService(createDocsLayoutWorkerMessageProtocol(worker));
        this._runtime = toModule<IDocsLayoutWorkerRuntime>(
            this._channelService.requestChannel(DOCS_LAYOUT_WORKER_CHANNEL)
        );
        this._initialization = this._verifyCapabilities();
    }

    initialize(): Promise<void> {
        return this._initialization;
    }

    getCapabilities(): Promise<IDocsLayoutWorkerCapabilities> {
        return this._runtime.getCapabilities();
    }

    async createSession(request: IDocLayoutCreateSessionRequest): Promise<void> {
        await this._initialization;
        return this._runtime.createSession(request);
    }

    async startLayout(request: IDocLayoutStartRequest): Promise<IDocLayoutStartResult> {
        await this._initialization;
        return this._runtime.startLayout(request);
    }

    async stepLayout(request: IDocLayoutStepRequest): Promise<IDocLayoutStepResult> {
        await this._initialization;
        return this._runtime.stepLayout(request);
    }

    async publishBacklog(request: Omit<IDocLayoutStepRequest, 'budgetMs'>): Promise<IDocLayoutStepResult> {
        await this._initialization;
        return this._runtime.publishBacklog(request);
    }

    async cancelLayout(request: IDocLayoutCancelRequest): Promise<void> {
        await this._initialization;
        return this._runtime.cancelLayout(request);
    }

    async disposeLayoutMount(request: IDocLayoutDisposeMountRequest): Promise<void> {
        await this._initialization;
        return this._runtime.disposeLayoutMount(request);
    }

    async disposeSession(request: IDocLayoutDisposeSessionRequest): Promise<void> {
        await this._initialization;
        return this._runtime.disposeSession(request);
    }

    override dispose(): void {
        this._channelService.dispose();
        super.dispose();
    }

    private async _verifyCapabilities(): Promise<void> {
        const capabilities = await this.getCapabilities();
        if (capabilities.protocolVersion !== DOCS_LAYOUT_WORKER_PROTOCOL_VERSION) {
            throw new DocsLayoutWorkerCapabilityError('Document layout Worker protocol version mismatch.');
        }
        if (!capabilities.offscreenCanvas || !capabilities.structuredClone) {
            throw new DocsLayoutWorkerCapabilityError(
                'Document layout Worker requires OffscreenCanvas and structured clone support.'
            );
        }

        const mainMetrics = FontCache.getMeasureText(
            capabilities.fontProbe.content,
            capabilities.fontProbe.font
        );
        const metricPairs = [
            [mainMetrics.width, capabilities.fontProbe.width],
            [mainMetrics.actualBoundingBoxAscent, capabilities.fontProbe.actualBoundingBoxAscent],
            [mainMetrics.actualBoundingBoxDescent, capabilities.fontProbe.actualBoundingBoxDescent],
        ];
        if (metricPairs.some(([mainValue, workerValue]) =>
            !Number.isFinite(mainValue) ||
            !Number.isFinite(workerValue) ||
            Math.abs(mainValue - workerValue) > FONT_METRICS_TOLERANCE
        )) {
            throw new DocsLayoutWorkerCapabilityError(
                'Document layout Worker font metrics differ from the main rendering context.'
            );
        }
    }
}

@DependentOn(UniverDocsPlugin)
export class UniverDocsLayoutWorkerPlugin extends Plugin {
    static override pluginName = 'DOCS_LAYOUT_WORKER_PLUGIN';
    static override packageName = pkg.name;
    static override version = pkg.version;

    private _worker: Worker | null = null;

    constructor(
        private readonly _config: IUniverDocsLayoutWorkerConfig,
        @Inject(Injector) override readonly _injector: Injector,
        @Inject(DocLayoutExecutorService) private readonly _layoutExecutorService: DocLayoutExecutorService
    ) {
        super();
    }

    override onStarting(): void {
        if (typeof this._config.workerFactory !== 'function') {
            throw new TypeError('[UniverDocsLayoutWorkerPlugin]: workerFactory is required.');
        }

        const worker = this._config.workerFactory();
        const client = new DocsLayoutWorkerClientService(worker);
        this._worker = worker;
        this._injector.add([DocsLayoutWorkerClientService, { useValue: client }]);
        this.disposeWithMe(client);
        this.disposeWithMe(this._layoutExecutorService.register(client));
    }

    override dispose(): void {
        super.dispose();
        this._worker?.terminate();
        this._worker = null;
    }
}
