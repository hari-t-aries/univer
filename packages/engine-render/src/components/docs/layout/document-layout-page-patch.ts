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
    IDocumentSkeletonCached,
    IDocumentSkeletonColumn,
    IDocumentSkeletonColumnGroup,
    IDocumentSkeletonColumnGroupColumn,
    IDocumentSkeletonDivide,
    IDocumentSkeletonDrawing,
    IDocumentSkeletonGlyph,
    IDocumentSkeletonLine,
    IDocumentSkeletonPage,
    IDocumentSkeletonRow,
    IDocumentSkeletonSection,
    IDocumentSkeletonTable,
} from '../../../basics/i-document-skeleton-cached';

export type IDocumentSkeletonGlyphPatch = Omit<IDocumentSkeletonGlyph, 'parent'>;

export interface IDocumentSkeletonDividePatch extends Omit<IDocumentSkeletonDivide, 'glyphGroup' | 'parent'> {
    glyphGroup: IDocumentSkeletonGlyphPatch[];
}

export interface IDocumentSkeletonLinePatch extends Omit<IDocumentSkeletonLine, 'divides' | 'parent'> {
    divides: IDocumentSkeletonDividePatch[];
}

export interface IDocumentSkeletonColumnPatch extends Omit<IDocumentSkeletonColumn, 'lines' | 'parent'> {
    lines: IDocumentSkeletonLinePatch[];
}

export interface IDocumentSkeletonSectionPatch extends Omit<IDocumentSkeletonSection, 'columns' | 'parent'> {
    columns: IDocumentSkeletonColumnPatch[];
}

export interface IDocumentSkeletonRowPatch extends Omit<IDocumentSkeletonRow, 'cells' | 'parent'> {
    cells: IDocumentSkeletonPagePatch[];
}

export interface IDocumentSkeletonTablePatch extends Omit<IDocumentSkeletonTable, 'rows' | 'parent'> {
    rows: IDocumentSkeletonRowPatch[];
}

export interface IDocumentSkeletonColumnGroupColumnPatch extends Omit<IDocumentSkeletonColumnGroupColumn, 'page' | 'parent'> {
    page: IDocumentSkeletonPagePatch;
}

export interface IDocumentSkeletonColumnGroupPatch extends Omit<IDocumentSkeletonColumnGroup, 'columns' | 'parent'> {
    columns: IDocumentSkeletonColumnGroupColumnPatch[];
}

export interface IDocumentSkeletonPagePatch extends Omit<
    IDocumentSkeletonPage,
    'sections' | 'skeDrawings' | 'skeTables' | 'skeColumnGroups' | 'parent'
> {
    sections: IDocumentSkeletonSectionPatch[];
    skeDrawings: Array<[string, IDocumentSkeletonDrawing]>;
    skeTables: Array<[string, IDocumentSkeletonTablePatch]>;
    skeColumnGroups: Array<[string, IDocumentSkeletonColumnGroupPatch]>;
}

export type IDocumentSkeletonPageGeometryPatch = Omit<
    IDocumentSkeletonPagePatch,
    'sections' | 'skeDrawings' | 'skeTables' | 'skeColumnGroups'
>;

export type IDocumentSkeletonSectionGeometryPatch = Omit<IDocumentSkeletonSectionPatch, 'columns'>;
export type IDocumentSkeletonColumnGeometryPatch = Omit<IDocumentSkeletonColumnPatch, 'lines'>;

export interface IDocumentSkeletonContinuousFlowPatch {
    sectionIndex: number;
    section: IDocumentSkeletonSectionGeometryPatch;
    columnIndex: number;
    column: IDocumentSkeletonColumnGeometryPatch;
    lineIndex: number;
    lines: IDocumentSkeletonLinePatch[];
    trailingColumns: IDocumentSkeletonColumnPatch[];
    trailingSections: IDocumentSkeletonSectionPatch[];
}

export interface IDocumentSkeletonContinuousBlockPatch {
    pageIndex: number;
    page: IDocumentSkeletonPageGeometryPatch;
    flow: IDocumentSkeletonContinuousFlowPatch;
    skeDrawings: Array<[string, IDocumentSkeletonDrawing]>;
    skeTables: Array<[string, IDocumentSkeletonTablePatch]>;
    skeColumnGroups: Array<[string, IDocumentSkeletonColumnGroupPatch]>;
    previousHeight: number;
    heightDelta: number;
}

function withoutParent<T extends { parent?: unknown }>(value: T): Omit<T, 'parent'> {
    const copy = { ...value };
    delete copy.parent;
    return copy;
}

function serializeDivide(source: IDocumentSkeletonDivide): IDocumentSkeletonDividePatch {
    return {
        ...withoutParent(source),
        glyphGroup: source.glyphGroup.map(withoutParent),
    };
}

export function serializeDocumentSkeletonLine(source: IDocumentSkeletonLine): IDocumentSkeletonLinePatch {
    return {
        ...withoutParent(source),
        bullet: source.bullet == null ? undefined : { ...source.bullet },
        divides: source.divides.map(serializeDivide),
    };
}

function serializeColumn(source: IDocumentSkeletonColumn): IDocumentSkeletonColumnPatch {
    return {
        ...withoutParent(source),
        lines: source.lines.map(serializeDocumentSkeletonLine),
    };
}

function serializeSection(source: IDocumentSkeletonSection): IDocumentSkeletonSectionPatch {
    return {
        ...withoutParent(source),
        columns: source.columns.map(serializeColumn),
    };
}

function serializeTable(source: IDocumentSkeletonTable): IDocumentSkeletonTablePatch {
    return {
        ...withoutParent(source),
        rows: source.rows.map((row) => ({
            ...withoutParent(row),
            cells: row.cells.map(serializeDocumentSkeletonPage),
        })),
    };
}

function serializeColumnGroup(source: IDocumentSkeletonColumnGroup): IDocumentSkeletonColumnGroupPatch {
    return {
        ...withoutParent(source),
        columns: source.columns.map((column) => ({
            ...withoutParent(column),
            page: serializeDocumentSkeletonPage(column.page),
        })),
    };
}

export function serializeDocumentSkeletonPage(source: IDocumentSkeletonPage): IDocumentSkeletonPagePatch {
    return {
        ...withoutParent(source),
        sections: source.sections.map(serializeSection),
        skeDrawings: [...source.skeDrawings],
        skeTables: [...source.skeTables].map(([tableId, table]) => [tableId, serializeTable(table)]),
        skeColumnGroups: [...source.skeColumnGroups].map(([groupId, group]) => [groupId, serializeColumnGroup(group)]),
    };
}

function hydrateDivide(source: IDocumentSkeletonDividePatch, parent: IDocumentSkeletonLine): IDocumentSkeletonDivide {
    const divide: IDocumentSkeletonDivide = {
        ...source,
        glyphGroup: [],
        parent,
    };
    divide.glyphGroup = source.glyphGroup.map((glyph) => ({ ...glyph, parent: divide }));
    return divide;
}

export function hydrateDocumentSkeletonLine(
    source: IDocumentSkeletonLinePatch,
    parent: IDocumentSkeletonColumn
): IDocumentSkeletonLine {
    const line: IDocumentSkeletonLine = {
        ...source,
        divides: [],
        parent,
    };
    line.divides = source.divides.map((divide) => hydrateDivide(divide, line));
    return line;
}

function hydrateColumn(source: IDocumentSkeletonColumnPatch, parent: IDocumentSkeletonSection): IDocumentSkeletonColumn {
    const column: IDocumentSkeletonColumn = {
        ...source,
        lines: [],
        parent,
    };
    column.lines = source.lines.map((line) => hydrateDocumentSkeletonLine(line, column));
    return column;
}

function hydrateSection(source: IDocumentSkeletonSectionPatch, parent: IDocumentSkeletonPage): IDocumentSkeletonSection {
    const section: IDocumentSkeletonSection = {
        ...source,
        columns: [],
        parent,
    };
    section.columns = source.columns.map((column) => hydrateColumn(column, section));
    return section;
}

function hydrateTable(source: IDocumentSkeletonTablePatch, parent: IDocumentSkeletonPage): IDocumentSkeletonTable {
    const table: IDocumentSkeletonTable = {
        ...source,
        rows: [],
        parent,
    };
    table.rows = source.rows.map((sourceRow) => {
        const row: IDocumentSkeletonRow = {
            ...sourceRow,
            cells: [],
            parent: table,
        };
        row.cells = sourceRow.cells.map((cell) => hydrateDocumentSkeletonPage(cell, row));
        return row;
    });
    return table;
}

function hydrateColumnGroup(
    source: IDocumentSkeletonColumnGroupPatch,
    parent: IDocumentSkeletonPage
): IDocumentSkeletonColumnGroup {
    const group: IDocumentSkeletonColumnGroup = {
        ...source,
        columns: [],
        parent,
    };
    group.columns = source.columns.map((sourceColumn) => {
        const page = hydrateDocumentSkeletonPage(sourceColumn.page);
        const column: IDocumentSkeletonColumnGroupColumn = {
            ...sourceColumn,
            page,
            parent: group,
        };
        page.parent = column;
        return column;
    });
    return group;
}

export function hydrateDocumentSkeletonPage(
    source: IDocumentSkeletonPagePatch,
    parent?: IDocumentSkeletonCached | IDocumentSkeletonRow | IDocumentSkeletonColumnGroupColumn
): IDocumentSkeletonPage {
    const page: IDocumentSkeletonPage = {
        ...source,
        sections: [],
        skeDrawings: new Map(source.skeDrawings),
        skeTables: new Map(),
        skeColumnGroups: new Map(),
        parent,
    };
    page.sections = source.sections.map((section) => hydrateSection(section, page));
    page.skeTables = new Map(source.skeTables.map(([tableId, table]) => [tableId, hydrateTable(table, page)]));
    page.skeColumnGroups = new Map(source.skeColumnGroups.map(([groupId, group]) => [groupId, hydrateColumnGroup(group, page)]));
    return page;
}

interface IDocumentSkeletonFlowCursor {
    sectionIndex: number;
    columnIndex: number;
    lineIndex: number;
}

function getFlowLineCount(page: IDocumentSkeletonPagePatch): number {
    return page.sections.reduce(
        (sectionCount, section) => sectionCount + section.columns.reduce(
            (columnCount, column) => columnCount + column.lines.length,
            0
        ),
        0
    );
}

function findFlowLineIndex(page: IDocumentSkeletonPagePatch, offset: number): number {
    let flowLineIndex = 0;
    for (const section of page.sections) {
        for (const column of section.columns) {
            for (const line of column.lines) {
                if (line.ed >= offset) {
                    return flowLineIndex;
                }
                flowLineIndex++;
            }
        }
    }
    return flowLineIndex;
}

function resolveFlowCursor(page: IDocumentSkeletonPagePatch, flowLineIndex: number): IDocumentSkeletonFlowCursor {
    let remaining = flowLineIndex;
    for (let sectionIndex = 0; sectionIndex < page.sections.length; sectionIndex++) {
        const section = page.sections[sectionIndex];
        for (let columnIndex = 0; columnIndex < section.columns.length; columnIndex++) {
            const lineCount = section.columns[columnIndex].lines.length;
            if (remaining < lineCount) {
                return { sectionIndex, columnIndex, lineIndex: remaining };
            }
            remaining -= lineCount;
        }
    }

    const sectionIndex = Math.max(0, page.sections.length - 1);
    const section = page.sections[sectionIndex];
    const columnIndex = Math.max(0, (section?.columns.length ?? 1) - 1);
    return {
        sectionIndex,
        columnIndex,
        lineIndex: section?.columns[columnIndex]?.lines.length ?? 0,
    };
}

function withoutPageFlow(source: IDocumentSkeletonPagePatch): IDocumentSkeletonPageGeometryPatch {
    const { sections, skeDrawings, skeTables, skeColumnGroups, ...page } = source;
    void sections;
    void skeDrawings;
    void skeTables;
    void skeColumnGroups;
    return page;
}

/**
 * Serializes only the changed suffix of a continuous document's logical page.
 * The boundary line is deliberately republished because paragraph spacing can
 * alter it when the next block is appended.
 */
export function serializeDocumentSkeletonContinuousBlock(
    currentPage: IDocumentSkeletonPage,
    previousPage: IDocumentSkeletonPagePatch | null,
    replacementOffset?: number
): { block: IDocumentSkeletonContinuousBlockPatch; snapshot: IDocumentSkeletonPagePatch } {
    const snapshot = serializeDocumentSkeletonPage(currentPage);
    const currentLineCount = getFlowLineCount(snapshot);
    const previousLineCount = previousPage == null ? 0 : getFlowLineCount(previousPage);
    const replacementLineIndex = previousPage == null
        ? 0
        : replacementOffset == null
            ? Math.max(0, Math.min(previousLineCount, currentLineCount) - 1)
            : Math.min(
                findFlowLineIndex(previousPage, replacementOffset),
                findFlowLineIndex(snapshot, replacementOffset)
            );
    const cursor = resolveFlowCursor(snapshot, replacementLineIndex);
    const section = snapshot.sections[cursor.sectionIndex];
    const column = section?.columns[cursor.columnIndex];
    if (section == null || column == null) {
        throw new Error('Continuous document layout requires at least one section and column.');
    }

    const { columns, ...sectionGeometry } = section;
    const { lines, ...columnGeometry } = column;
    void columns;
    void lines;

    return {
        snapshot,
        block: {
            pageIndex: 0,
            page: withoutPageFlow(snapshot),
            flow: {
                sectionIndex: cursor.sectionIndex,
                section: sectionGeometry,
                columnIndex: cursor.columnIndex,
                column: columnGeometry,
                lineIndex: cursor.lineIndex,
                lines: column.lines.slice(cursor.lineIndex),
                trailingColumns: section.columns.slice(cursor.columnIndex + 1),
                trailingSections: snapshot.sections.slice(cursor.sectionIndex + 1),
            },
            skeDrawings: snapshot.skeDrawings,
            skeTables: snapshot.skeTables,
            skeColumnGroups: snapshot.skeColumnGroups,
            previousHeight: previousPage?.height ?? 0,
            heightDelta: snapshot.height - (previousPage?.height ?? 0),
        },
    };
}

export function applyDocumentSkeletonContinuousBlock(
    target: IDocumentSkeletonCached,
    patch: IDocumentSkeletonContinuousBlockPatch
): IDocumentSkeletonPage {
    const { flow } = patch;
    let page = target.pages[patch.pageIndex];
    if (page == null) {
        page = hydrateDocumentSkeletonPage({
            ...patch.page,
            sections: [{
                ...flow.section,
                columns: [{
                    ...flow.column,
                    lines: flow.lines,
                }, ...flow.trailingColumns],
            }, ...flow.trailingSections],
            skeDrawings: patch.skeDrawings,
            skeTables: patch.skeTables,
            skeColumnGroups: patch.skeColumnGroups,
        }, target);
        target.pages[patch.pageIndex] = page;
        return page;
    }

    const sections = page.sections;
    const existingSection = sections[flow.sectionIndex];
    if (existingSection == null) {
        sections.splice(flow.sectionIndex, sections.length - flow.sectionIndex, hydrateSection({
            ...flow.section,
            columns: [{
                ...flow.column,
                lines: flow.lines,
            }, ...flow.trailingColumns],
        }, page), ...flow.trailingSections.map((section) => hydrateSection(section, page)));
    } else {
        const columns = existingSection.columns;
        const existingColumn = columns[flow.columnIndex];
        Object.assign(existingSection, flow.section, { columns, parent: page });
        if (existingColumn == null) {
            columns.splice(flow.columnIndex, columns.length - flow.columnIndex, hydrateColumn({
                ...flow.column,
                lines: flow.lines,
            }, existingSection), ...flow.trailingColumns.map((column) => hydrateColumn(column, existingSection)));
        } else {
            const lines = existingColumn.lines;
            Object.assign(existingColumn, flow.column, { lines, parent: existingSection });
            lines.splice(
                flow.lineIndex,
                lines.length - flow.lineIndex,
                ...flow.lines.map((line) => hydrateDocumentSkeletonLine(line, existingColumn))
            );
            columns.splice(
                flow.columnIndex + 1,
                columns.length - flow.columnIndex - 1,
                ...flow.trailingColumns.map((column) => hydrateColumn(column, existingSection))
            );
        }
        sections.splice(
            flow.sectionIndex + 1,
            sections.length - flow.sectionIndex - 1,
            ...flow.trailingSections.map((section) => hydrateSection(section, page))
        );
    }

    Object.assign(page, patch.page, {
        sections,
        skeDrawings: new Map(patch.skeDrawings),
        skeTables: new Map(patch.skeTables.map(([tableId, table]) => [tableId, hydrateTable(table, page)])),
        skeColumnGroups: new Map(
            patch.skeColumnGroups.map(([groupId, group]) => [groupId, hydrateColumnGroup(group, page)])
        ),
        parent: target,
    });
    return page;
}
