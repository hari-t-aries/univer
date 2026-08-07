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

import { DocumentDataModel, LocaleService } from '@univerjs/core';
import { DocLayoutExecutorType, DocLayoutSessionStatus, type IDocLayoutCancelRequest, type IDocLayoutCreateSessionRequest, type IDocLayoutDisposeMountRequest, type IDocLayoutDisposeSessionRequest, type IDocLayoutMountIdentity, type IDocLayoutStartRequest, type IDocLayoutStartResult, type IDocLayoutStepRequest, type IDocLayoutStepResult } from '@univerjs/docs';
import { DocumentLayoutSession, FontCache, type IDocsCustomBlockRenderViewport, setDocsCustomBlockRenderViewportProvider } from '@univerjs/engine-render';
import { ChannelService, fromModule, type IMessageProtocol } from '@univerjs/rpc';
import { Observable, shareReplay } from 'rxjs';
import { DOCS_LAYOUT_WORKER_CHANNEL, DOCS_LAYOUT_WORKER_PROTOCOL_VERSION, type IDocsLayoutWorkerCapabilities, type IDocsLayoutWorkerRuntime } from './protocol';

const FONT_PROBE_CONTENT = 'Univer 文档 Worker 0123456789';
const FONT_PROBE_STYLE = '16px Arial';

interface IDocsLayoutWorkerSession {
    sessionEpoch: number;
    dataModel: DocumentDataModel;
    layoutSessions: Map<string, IDocsLayoutWorkerMount>;
    localeService: LocaleService;
    modelRevision: number;
}

interface IDocsLayoutWorkerMount {
    mountId: string;
    layoutSession: DocumentLayoutSession;
    customBlockViewports: Record<string, IDocsCustomBlockRenderViewport>;
    metricsRevision: number;
    mountEpoch: number;
    viewportEpoch: number;
}

function createDocsLayoutWorkerMessageProtocol(): IMessageProtocol {
    return {
        send(message: unknown): void {
            postMessage(message);
        },
        onMessage: new Observable<unknown>((subscriber) => {
            const handler = (event: MessageEvent) => subscriber.next(event.data);
            addEventListener('message', handler);
            return () => removeEventListener('message', handler);
        }).pipe(shareReplay({ bufferSize: 1, refCount: true })),
    };
}

export class DocsLayoutWorkerRuntime implements IDocsLayoutWorkerRuntime {
    private readonly _sessions = new Map<string, IDocsLayoutWorkerSession>();
    readonly type = DocLayoutExecutorType.WORKER;

    initialize(): Promise<void> {
        return Promise.resolve();
    }

    async getCapabilities(): Promise<IDocsLayoutWorkerCapabilities> {
        const metrics = FontCache.getMeasureText(FONT_PROBE_CONTENT, FONT_PROBE_STYLE);
        return {
            protocolVersion: DOCS_LAYOUT_WORKER_PROTOCOL_VERSION,
            executor: DocLayoutExecutorType.WORKER,
            offscreenCanvas: typeof OffscreenCanvas !== 'undefined',
            structuredClone: typeof structuredClone === 'function',
            fontProbe: {
                content: FONT_PROBE_CONTENT,
                font: FONT_PROBE_STYLE,
                width: metrics.width,
                actualBoundingBoxAscent: metrics.actualBoundingBoxAscent,
                actualBoundingBoxDescent: metrics.actualBoundingBoxDescent,
            },
        };
    }

    async recover(): Promise<void> {
        for (const session of this._sessions.values()) {
            for (const mount of session.layoutSessions.values()) {
                mount.layoutSession.dispose();
            }
        }
        this._sessions.clear();
    }

    async createSession(request: IDocLayoutCreateSessionRequest): Promise<void> {
        if (typeof OffscreenCanvas === 'undefined') {
            throw new Error('Document layout Worker requires OffscreenCanvas text measurement support.');
        }

        const currentSession = this._sessions.get(request.unitId);
        if (currentSession != null && request.sessionEpoch < currentSession.sessionEpoch) {
            return;
        }
        this._disposeSession(request.unitId);

        const dataModel = new DocumentDataModel(request.snapshot);
        const localeService = new LocaleService();
        if (request.localeData != null) {
            localeService.load({ [request.locale]: request.localeData });
        }
        localeService.setLocale(request.locale);
        localeService.setDirection(request.direction);
        this._sessions.set(request.unitId, {
            sessionEpoch: request.sessionEpoch,
            dataModel,
            layoutSessions: new Map(),
            localeService,
            modelRevision: request.modelRevision,
        });
    }

    async startLayout(request: IDocLayoutStartRequest): Promise<IDocLayoutStartResult> {
        const session = this._sessions.get(request.unitId);
        if (session == null) {
            return { status: DocLayoutSessionStatus.NOT_FOUND };
        }

        if (session.modelRevision !== request.baseRevision) {
            return {
                status: DocLayoutSessionStatus.RESNAPSHOT_REQUIRED,
                modelRevision: session.modelRevision,
            };
        }

        for (const mutation of request.mutations) {
            if (
                mutation.baseRevision !== session.modelRevision ||
                mutation.modelRevision !== mutation.baseRevision + 1
            ) {
                return {
                    status: DocLayoutSessionStatus.RESNAPSHOT_REQUIRED,
                    modelRevision: session.modelRevision,
                };
            }
            session.dataModel.apply(mutation.actions);
            session.modelRevision = mutation.modelRevision;
        }
        if (session.modelRevision !== request.modelRevision) {
            return {
                status: DocLayoutSessionStatus.RESNAPSHOT_REQUIRED,
                modelRevision: session.modelRevision,
            };
        }
        if (request.mutations.length > 0) {
            for (const mount of session.layoutSessions.values()) {
                mount.layoutSession.resetDataModel(session.dataModel);
            }
        }

        let mount = session.layoutSessions.get(request.mountId);
        if (
            mount != null && (
                request.mountEpoch < mount.mountEpoch ||
                (request.mountEpoch === mount.mountEpoch && request.viewportEpoch < mount.viewportEpoch)
            )
        ) {
            return { status: DocLayoutSessionStatus.SUPERSEDED };
        }
        if (mount != null && request.mountEpoch > mount.mountEpoch) {
            mount.layoutSession.dispose();
            session.layoutSessions.delete(request.mountId);
            mount = undefined;
        }
        if (mount == null) {
            mount = {
                mountId: request.mountId,
                layoutSession: new DocumentLayoutSession(session.dataModel, session.localeService),
                customBlockViewports: request.customBlockViewports,
                metricsRevision: request.metricsRevision,
                mountEpoch: request.mountEpoch,
                viewportEpoch: request.viewportEpoch,
            };
            session.layoutSessions.set(request.mountId, mount);
        } else {
            mount.customBlockViewports = request.customBlockViewports;
            mount.metricsRevision = request.metricsRevision;
            mount.viewportEpoch = request.viewportEpoch;
        }
        const generation = mount.layoutSession.start({
            reason: request.reason,
            anchor: request.anchor,
            priorityAnchor: request.priorityAnchor,
            invalidation: request.invalidation,
        });
        return {
            status: DocLayoutSessionStatus.ACCEPTED,
            step: this._runLayoutStep(session, mount, generation, request.budgetMs),
        };
    }

    async stepLayout(request: IDocLayoutStepRequest): Promise<IDocLayoutStepResult> {
        const session = this._getSession(request.unitId);
        const mount = this._getLayoutMount(session, request);
        return this._runLayoutStep(session, mount, request.generation, request.budgetMs);
    }

    async publishBacklog(request: Omit<IDocLayoutStepRequest, 'budgetMs'>): Promise<IDocLayoutStepResult> {
        const session = this._getSession(request.unitId);
        const mount = this._getLayoutMount(session, request);
        return this._runWithCustomBlockViewports(session, mount, () => ({
            ...mount.layoutSession.publishBacklog(request.generation),
            unitId: request.unitId,
            mountId: request.mountId,
            mountEpoch: mount.mountEpoch,
            viewportEpoch: mount.viewportEpoch,
            modelRevision: session.modelRevision,
            metricsRevision: mount.metricsRevision,
        }));
    }

    async cancelLayout(request: IDocLayoutCancelRequest): Promise<void> {
        const mount = this._sessions.get(request.unitId)?.layoutSessions.get(request.mountId);
        if (
            mount?.mountEpoch === request.mountEpoch &&
            mount.viewportEpoch === request.viewportEpoch
        ) {
            mount.layoutSession.cancel(request.generation);
        }
    }

    async disposeLayoutMount(request: IDocLayoutDisposeMountRequest): Promise<void> {
        const session = this._sessions.get(request.unitId);
        const mount = session?.layoutSessions.get(request.mountId);
        if (
            session == null ||
            mount == null ||
            mount.mountEpoch !== request.mountEpoch ||
            mount.viewportEpoch !== request.viewportEpoch
        ) {
            return;
        }

        session.layoutSessions.delete(request.mountId);
        mount.layoutSession.dispose();
    }

    async disposeSession(request: IDocLayoutDisposeSessionRequest): Promise<void> {
        const session = this._sessions.get(request.unitId);
        if (session?.sessionEpoch !== request.sessionEpoch) {
            return;
        }
        this._disposeSession(request.unitId);
    }

    dispose(): void {
        for (const unitId of this._sessions.keys()) {
            this._disposeSession(unitId);
        }
    }

    private _getSession(unitId: string): IDocsLayoutWorkerSession {
        const session = this._sessions.get(unitId);
        if (session == null) {
            throw new Error(`Document layout Worker session not found for unit "${unitId}".`);
        }
        return session;
    }

    private _getLayoutMount(
        session: IDocsLayoutWorkerSession,
        request: IDocLayoutMountIdentity
    ): IDocsLayoutWorkerMount {
        const mount = session.layoutSessions.get(request.mountId);
        if (mount == null) {
            throw new Error(`Document layout Worker mount not found: "${request.mountId}".`);
        }
        if (
            mount.mountEpoch !== request.mountEpoch ||
            mount.viewportEpoch !== request.viewportEpoch
        ) {
            throw new Error(`Document layout Worker rejected a stale mount publication: "${request.mountId}".`);
        }
        return mount;
    }

    private _runLayoutStep(
        session: IDocsLayoutWorkerSession,
        mount: IDocsLayoutWorkerMount,
        generation: number,
        budgetMs: number
    ): IDocLayoutStepResult {
        return this._runWithCustomBlockViewports(session, mount, () => ({
            ...mount.layoutSession.step(generation, budgetMs),
            unitId: session.dataModel.getUnitId(),
            mountId: mount.mountId,
            mountEpoch: mount.mountEpoch,
            viewportEpoch: mount.viewportEpoch,
            modelRevision: session.modelRevision,
            metricsRevision: mount.metricsRevision,
        }));
    }

    private _runWithCustomBlockViewports<T>(
        session: IDocsLayoutWorkerSession,
        mount: IDocsLayoutWorkerMount,
        run: () => T
    ): T {
        const unregister = setDocsCustomBlockRenderViewportProvider((unitId, blockId) =>
            unitId === session.dataModel.getUnitId() ? mount.customBlockViewports[blockId] : null
        );
        try {
            return run();
        } finally {
            unregister();
        }
    }

    private _disposeSession(unitId: string): void {
        const session = this._sessions.get(unitId);
        if (session == null) {
            return;
        }

        this._sessions.delete(unitId);
        for (const mount of session.layoutSessions.values()) {
            mount.layoutSession.dispose();
        }
        session.layoutSessions.clear();
        session.dataModel.dispose();
        session.localeService.dispose();
    }
}

export function startDocsLayoutWorker(): ChannelService {
    const channelService = new ChannelService(createDocsLayoutWorkerMessageProtocol());
    channelService.registerChannel(DOCS_LAYOUT_WORKER_CHANNEL, fromModule(new DocsLayoutWorkerRuntime()));
    return channelService;
}
