// Test-process deadline: settling the exit promise must also release its timer.
export async function childExitDeadline(exit, milliseconds, expired) {
  let timer
  try {
    return await Promise.race([exit, new Promise(resolve => { timer = setTimeout(resolve, milliseconds, expired) })])
  } finally {
    clearTimeout(timer)
  }
}

export function stopHost(child, done) {
  const input = child.stdin
  if (child.exitCode !== null || child.signalCode !== null || !input.writable) return done
  const sent = new Promise((resolve, reject) => {
    const failed = error => error.code === 'EPIPE' ? resolve() : reject(error)
    input.once('error', failed)
    input.write('{"action":"stop"}\n', error => {
      if (error) failed(error)
      else { input.off('error', failed); resolve() }
    })
  })
  return sent.then(() => done)
}
