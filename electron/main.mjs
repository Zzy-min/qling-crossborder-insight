import { app, BrowserWindow, shell } from 'electron'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { externalNavigationAction, windowOptions } from './window-policy.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

function createWindow() {
  const window = new BrowserWindow(windowOptions)
  window.webContents.setWindowOpenHandler(({ url }) => {
    const result = externalNavigationAction(url)
    if (result.openExternal) void shell.openExternal(url)
    return { action: result.action }
  })
  const load = window.loadFile(join(root, 'dist', 'index.html'))
  const smokePath = process.env.QLING_DESKTOP_SMOKE_PATH
  if (smokePath) {
    void load.then(async () => {
      const deadline = Date.now() + 10000
      let rendered = null
      while (Date.now() < deadline) {
        rendered = await window.webContents.executeJavaScript(`(() => {
          const text = document.body?.innerText ?? ''
          return {
            heading: document.querySelector('h1')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
            hasDecisionRail: text.includes('本次决策') && text.includes('引用绑定覆盖率'),
            hasWorkflowNav: text.includes('数据准备') && text.includes('证据与风险') && text.includes('决策报告'),
            hasLocalPrivacyStamp: text.includes('LOCAL FIRST'),
          }
        })()`)
        if (rendered.heading && rendered.hasDecisionRail && rendered.hasWorkflowNav && rendered.hasLocalPrivacyStamp) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      const renderReady = Boolean(rendered?.heading && rendered.hasDecisionRail && rendered.hasWorkflowNav && rendered.hasLocalPrivacyStamp)
      await writeFile(smokePath, `${JSON.stringify({ loaded: true, renderReady, title: window.getTitle(), url: window.webContents.getURL(), rendered })}\n`, { encoding: 'utf8', flag: 'wx' })
      app.quit()
    }).catch(async (error) => {
      await writeFile(smokePath, `${JSON.stringify({ loaded: false, error: error instanceof Error ? error.message : String(error) })}\n`, { encoding: 'utf8', flag: 'wx' })
      app.exit(1)
    })
  }
}

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
