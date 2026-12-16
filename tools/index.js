import { filesystemTools } from './filesystem.js';
import { terminalTools } from './terminal.js';
import { systemTools } from './system.js';
import { taskTools } from './task.js';
import { webTools } from './web.js';
import { webSearchTools } from './web-search.js';
import { mediaSearchTools } from './media-search.js';
import { sendMediaTools } from './send-media.js';
import { songTools } from './song.js';
import { videoTools } from './video.js';
import { readManyTools } from './read-many.js';
import { parallelTools } from './parallel.js';
import { jobTools } from './jobs.js';
import { todoTools } from './todo.js';
import { memoryTools } from './memory.js';
import { verifyTools } from './verify.js';
import { projectTools } from './project.js';
import { computerTools } from './computer.js';
import { qemuTools } from './qemu.js';
import { vmMacroTools } from './vm-macros.js';
import { browserTools } from './browser.js';
import { computerExtraTools } from './computer-extra.js';
import { docxTools } from './docx.js';
import { docxMacroTools } from './docx-macro.js';
import { formatDocxTools } from './format-docx.js';
import { renderCheckTools } from './render-check.js';
import { logoTools } from './logo.js';
import { discoveryTools } from './discovery.js';
import { githubTools, githubPrTools } from './github.js';
import { gmailTools } from './gmail.js';
import { pluginTools } from './plugins.js';
import { saasTools } from './saas.js';
import { workflowTools } from './workflow.js';
import { dagTools } from './dag.js';
import { voiceCloneTools } from './voice-clone.js';
import { motionTools } from './motion.js';
import { taskLogTools } from './task-log.js';
import { ToolRegistry } from './registry.js';

/** Registry with every built-in tool. */
// Tool groups with their source module (used by core/registry-manifest.js for
// the manifest's `cmd` field: "<module>#<tool>"). Computer/browser/qemu tools
// are opt-in and register under their own modules when enabled.
const GROUPS = [
  [filesystemTools, 'tools/filesystem.js'],
  [webTools, 'tools/web.js'],
  [webSearchTools, 'tools/web-search.js'],
  [mediaSearchTools, 'tools/media-search.js'],
  [sendMediaTools, 'tools/send-media.js'],
  [songTools, 'tools/song.js'],
  [videoTools, 'tools/video.js'],
  [readManyTools, 'tools/read-many.js'],
  [parallelTools, 'tools/parallel.js'],
  [jobTools, 'tools/jobs.js'],
  [todoTools, 'tools/todo.js'],
  [memoryTools, 'tools/memory.js'],
  [verifyTools, 'tools/verify.js'],
  [terminalTools, 'tools/terminal.js'],
  [systemTools, 'tools/system.js'],
  [docxTools, 'tools/docx.js'],
  [docxMacroTools, 'tools/docx-macro.js'],
  [formatDocxTools, 'tools/format-docx.js'],
  [renderCheckTools, 'tools/render-check.js'],
  [logoTools, 'tools/logo.js'],
  [discoveryTools, 'tools/discovery.js'],
  [workflowTools, 'tools/workflow.js'],
  [dagTools, 'tools/dag.js'],
  [voiceCloneTools, 'tools/voice-clone.js'],
  [motionTools, 'tools/motion.js'],
  [taskLogTools, 'tools/task-log.js'],
  [taskTools, 'tools/task.js'],
  [projectTools, 'tools/project.js'],
  [githubTools, 'tools/github.js'],
  [githubPrTools, 'tools/github.js'],
  [gmailTools, 'tools/gmail.js'],
  [pluginTools, 'tools/plugins.js'],
  [saasTools, 'tools/saas.js'],
];

/** Computer-use tools are opt-in: pass { computer: true } (index.js does so when settings.computer.enabled or PUTER_COMPUTER_USE=1). */
export function createDefaultRegistry({ computer = false, browser = false, qemu = false } = {}) {
  const registry = new ToolRegistry();
  for (const [tools, source] of GROUPS) registry.registerAll(tools, source);
  if (computer) {
    registry.registerAll(computerTools, 'tools/computer.js');
    registry.registerAll(computerExtraTools, 'tools/computer-extra.js');
  }
  if (qemu) {
    registry.registerAll(qemuTools, 'tools/qemu.js');
    registry.registerAll(vmMacroTools, 'tools/vm-macros.js');
  }
  if (browser) registry.registerAll(browserTools, 'tools/browser.js');
  return registry;
}
