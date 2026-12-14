// What runs after "Clear and resume" cleared the conversation, with the engine's calls passed in.
export type ResumeIO = {
  // $.command.run of token-diet:handoff with these args; rejects when the command is not there.
  run: (args: string) => Promise<unknown>
  sleep: (ms: number) => Promise<unknown>
  // $.prompt.fill: resolves whether the prompt box took the text.
  fill: (text: string) => Promise<boolean>
  toast: (text: string) => void
}

// Right after a clear the command list may still be rebuilding: a run at +60 ms was once refused,
// one at +400 ms went through. So: at once, then after 300 ms and 1500 ms more.
const WAITS = [0, 300, 1500]

// Starts the resume from `path`; if the command never runs, leaves it in the prompt box (one Enter)
// and says so, or gives the whole command when the box would not take it. Resolves whether it ran.
export async function startResume(io: ResumeIO, path: string): Promise<boolean> {
  const args = `resume ${path}`
  for (const wait of WAITS) {
    if (wait > 0) await io.sleep(wait)
    try {
      await io.run(args)
      return true
    } catch {}
  }
  const command = `/token-diet:handoff ${args}`
  let filled = false
  try {
    filled = await io.fill(command)
  } catch {}
  io.toast(`Cleared. The resume did not start by itself: ${filled ? 'press Enter to run it' : `type ${command}`}`)
  return false
}

export type ClearIO = ResumeIO & {
  // Empties the conversation; false, or a rejection, when it was refused.
  clear: () => Promise<boolean>
  // Runs once the conversation is empty, before the resume.
  cleared: () => Promise<unknown>
}

// Clears the conversation and resumes from `path`. True only when both happened.
export async function clearThenResume(io: ClearIO, path: string): Promise<boolean> {
  let done = false
  try {
    done = await io.clear()
  } catch {}
  if (!done) {
    io.toast(`Could not clear the conversation: /clear, then /token-diet:handoff resume ${path}`)
    return false
  }
  await io.cleared()
  return startResume(io, path)
}
