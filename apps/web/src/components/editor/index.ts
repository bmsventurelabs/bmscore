/**
 * The structural vocabulary the three tools are assembled from.
 *
 * One entry point so a tool imports "the editor primitives" rather than five paths, and
 * so anything added here is visibly part of a set rather than a file somebody dropped in
 * `components/`.
 *
 * The two compound components come through `export * as`, which builds a real module
 * namespace. Assembling them into an object inside their own `'use client'` file instead
 * would export a single client reference that `.Root` cannot be read off — see the note
 * in `editor-surface.tsx`.
 */
export * as EditorSurface from './editor-surface';
export * as InspectorPanel from './inspector-panel';
export type { EditorSurfaceRootProps } from './editor-surface';
export type { InspectorPanelRootProps } from './inspector-panel';
export { EditorHeader } from './editor-header';
export { ToolSidebar } from './tool-sidebar';
export { LoadingSurface, ErrorSurface } from './surface-states';
