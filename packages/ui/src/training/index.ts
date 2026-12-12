/**
 * `@moonpie/ui/training`: the Training studio (datasets, the new-run wizard, live runs, exports), shared by the web
 * Studio and the desktop Studio. Each host passes a `TrainingHost` adapter. Pulls the chart kit, so import it from a
 * lazily loaded page.
 */
export { TrainingStudio, type TrainingStudioProps, type TrainingTab, type TrainingView } from './TrainingStudio';
export { Overview, RecipeCard, type OverviewProps } from './Overview';
export { DatasetsScreen, DatasetRow, type DatasetsScreenProps } from './Datasets';
export { DatasetLibrary, LibraryGrid, LibraryCard, type DatasetLibraryProps, type LibraryInitial, type LibraryMode } from './library/LibraryScreen';
export { HubBrowser, HubCard } from './library/HubBrowser';
export { HubDetailBody, PreviewGrid } from './library/HubDetail';
export { TextDetail, ColumnsPanel } from './library/TextDetail';
export { ImageDetail } from './library/ImageDetail';
export { RowEditor, RowFields, TurnsEditor } from './library/RowEditor';
export * as datasetLibrary from './library/lib';
export type { LibraryHost, ChatSummary, ImageFileKind } from './library-host';
export { NewRunWizard, RewardBuilder, ExportFields, type WizardProps } from './Wizard';
export { RunDetail, type RunDetailProps } from './RunDetail';
export { CourseEstimatePanel, CoursesPanel, TeacherStep, TeacherStudentBanner, studentLabel } from './Teach';
export { AdapterCard, ImportAdapterDialog, MixAdaptersDialog, type ImportAdapterDialogProps, type MixAdaptersDialogProps } from './Adapters';
export { RunsList, filterRuns, type RunsListProps, type RunStateFilter } from './RunsList';
export { useRunPoints } from './hooks';
export { HINTS, type HintId } from './hints';
export * from './model';
export { MediaTraining, ImageLoraCard, NewImageLora } from './MediaTraining';
