// A disconnected IPC pipe also covers a killed gateway, when its signal handlers cannot run.
// Closing the foreground CLI session releases only the temporary route it owns.
import { spawn } from 'node:child_process'

if (process.connected) {
  const serve = spawn('tailscale', ['serve', '--https=443', process.argv[2]], { stdio: 'ignore' })
  function stop() {
    serve.kill()
  }
  process.once('disconnect', stop)
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  function done() {
    if (process.connected) process.disconnect()
  }
  serve.once('error', done)
  serve.once('exit', done)
}
