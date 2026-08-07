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

import { DependentOn, Disposable, Inject, Injector, Plugin } from '@univerjs/core';
import { DocLayoutExecutorService, DocLayoutExecutorType, type IDocLayoutCancelRequest, type IDocLayoutCreateSessionRequest, type IDocLayoutDisposeMountRequest, type IDocLayoutDisposeSessionRequest, type IDocLayoutExecutor, type IDocLayoutStartRequest, type IDocLayoutStartResult, type IDocLayoutStepRequest, type IDocLayoutStepResult, UniverDocsPlugin } from '@univerjs/docs';
import { FontCache } from '@univerjs/engine-render';
import { ChannelService, type IMessageProtocol, toModule } from '@univerjs/rpc';
import { Observable, shareReplay } from 'rxjs';
import pkg from '../package.json';
import { DOCS_LAYOUT_WORKER_CHANNEL, DOCS_LAYOUT_WORKER_PROTOCOL_VERSION, type IDocsLayoutWorkerCapabilities, type IDocsLayoutWorkerRuntime } from './protocol';

const FONT_METRICS_TOLERANCE = 1;
const WORKER_REQUEST_TIMEOUT_MS = 15_000;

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
    private _worker: Worker | null = null;
    private _channelService: ChannelService | null = null;
    private _runtime: IDocsLayoutWorkerRuntime | null = null;
    private _initialization: Promise<void>;

    constructor(private readonly _workerFactory: () => Worker) {
        super();
        this._initialization = this._replaceRuntime();
    }

    initialize(): Promise<void> {
        return this._initialization;
    }

    getCapabilities(): Promise<IDocsLayoutWorkerCapabilities> {
        return this._getRuntime().getCapabilities();
    }

    async recover(): Promise<void> {
        this._initialization = this._replaceRuntime();
        await this._initialization;
    }

    async createSession(request: IDocLayoutCreateSessionRequest): Promise<void> {
        await this._initialization;
        return this._withTimeout(this._getRuntime().createSession(request), 'create session');
    }

    async startLayout(request: IDocLayoutStartRequest): Promise<IDocLayoutStartResult> {
        await this._initialization;
        return this._withTimeout(this._getRuntime().startLayout(request), 'start layout');
    }

    async stepLayout(request: IDocLayoutStepRequest): Promise<IDocLayoutStepResult> {
        await this._initialization;
        return this._withTimeout(this._getRuntime().stepLayout(request), 'step layout');
    }

    async publishBacklog(request: Omit<IDocLayoutStepRequest, 'budgetMs'>): Promise<IDocLayoutStepResult> {
        await this._initialization;
        return this._withTimeout(this._getRuntime().publishBacklog(request), 'publish layout backlog');
    }

    async cancelLayout(request: IDocLayoutCancelRequest): Promise<void> {
        await this._initialization;
        return this._withTimeout(this._getRuntime().cancelLayout(request), 'cancel layout');
    }

    async disposeLayoutMount(request: IDocLayoutDisposeMountRequest): Promise<void> {
        await this._initialization;
        return this._withTimeout(this._getRuntime().disposeLayoutMount(request), 'dispose layout mount');
    }

    async disposeSession(request: IDocLayoutDisposeSessionRequest): Promise<void> {
        await this._initialization;
        return this._withTimeout(this._getRuntime().disposeSession(request), 'dispose session');
    }

    override dispose(): void {
        this._disposeRuntime();
        super.dispose();
    }

    private async _replaceRuntime(): Promise<void> {
        this._disposeRuntime();
        const worker = this._workerFactory();
        const channelService = new ChannelService(createDocsLayoutWorkerMessageProtocol(worker));
        this._worker = worker;
        this._channelService = channelService;
        this._runtime = toModule<IDocsLayoutWorkerRuntime>(
            channelService.requestChannel(DOCS_LAYOUT_WORKER_CHANNEL)
        );
        await this._withTimeout(this._verifyCapabilities(), 'verify capabilities');
    }

    private _disposeRuntime(): void {
        this._channelService?.dispose();
        this._channelService = null;
        this._runtime = null;
        this._worker?.terminate();
        this._worker = null;
    }

    private _getRuntime(): IDocsLayoutWorkerRuntime {
        if (this._runtime == null) {
            throw new Error('Document layout Worker runtime is unavailable.');
        }
        return this._runtime;
    }

    private _withTimeout<T>(task: Promise<T>, operation: string): Promise<T> {
        // TODO(@ai-review): Recalibrate the fatal timeout with telemetry from image-heavy and deeply nested table documents before making it configurable.
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        const timeout = new Promise<never>((_resolve, reject) => {
            timeoutId = setTimeout(() => {
                reject(new Error(`Document layout Worker timed out while attempting to ${operation}.`));
            }, WORKER_REQUEST_TIMEOUT_MS);
        });
        return Promise.race([task, timeout]).finally(() => {
            if (timeoutId != null) {
                clearTimeout(timeoutId);
            }
        });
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

        const client = new DocsLayoutWorkerClientService(this._config.workerFactory);
        this._injector.add([DocsLayoutWorkerClientService, { useValue: client }]);
        this.disposeWithMe(client);
        this.disposeWithMe(this._layoutExecutorService.register(client));
    }
}

export { startDocsLayoutWorker } from './worker';
