import { createMeganeStores } from "@megane/stores/meganeStores";
import { VIEW_STATE_STORAGE_KEY } from "@megane/stores/useViewStateStore";
import { PIPELINE_UI_STORAGE_KEY } from "@megane/stores/usePipelineUIStore";

/**
 * The state of one document tab.
 *
 * Every Megane tab in JupyterLab (structure files and `.megane.json` pipelines
 * alike) mounts its own viewer and keeps it while another tab is in front, so
 * each has its own stores. What was opened in a tab, the edits made there and
 * the frames it reads from its file stay with it, and a file that is still
 * loading arrives in the tab that asked for it. Only the last camera and the
 * last panel tab are remembered for all of them, for the next file that is
 * opened.
 */
export class TabStores {
  readonly stores = createMeganeStores({
    persist: { camera: VIEW_STATE_STORAGE_KEY, pipelineUI: PIPELINE_UI_STORAGE_KEY },
  });
  private wasPlaying = false;

  /** The tab is being hidden: rest its player, whose frames nobody sees. */
  hide(): void {
    const { playing, pause } = this.stores.playback.getState();
    this.wasPlaying = playing;
    pause();
  }

  /** The tab is shown again: its player goes on where it was. */
  show(): void {
    if (this.wasPlaying) this.stores.playback.getState().play();
    this.wasPlaying = false;
  }

  /** The tab closed: free what it holds, here and in the parse worker. */
  close(): void {
    this.stores.pipeline.getState().reset();
    this.stores.destroy();
  }
}
