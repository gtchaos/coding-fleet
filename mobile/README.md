# Fleet Mobile

This Expo project implements the first offline slice of [RFC 0005](../docs/rfcs/0005-fleet-mobile.md#m0-walkthrough). The Fleet CLI has its own install and requires no mobile dependencies.

## Run locally

Use the repository's Node version. From the repository root, run

```sh
cd mobile
npm ci
npm run web -- --offline --localhost
```

The Web preview renders the React Native components. With the corresponding native development tools installed, run `npx expo run:ios` or `npx expo run:android` from this directory for a debug build. The fixtures are available only in development. Release builds show a development-build notice.

The app has two fictional Macs, each with the same two workspace names. All state is in memory. Reloading resets it. There is no pairing, photo-library access, model invocation or command execution. Agent names, models, modes and image support are examples.

## Try the offline flow

1. Under 对话, press + and type before selecting a model. Open 选择模型 and select deepseek-flash. Open and dismiss the image sheet, then add the sample image. Selecting Gemini keeps the image and disables sending. Switch back to Pi and send.
2. In Bots, enter a name and role and select a model. Close the sheet. Switch to Mac B via the computer row. The new Bot form should be empty. Return to Mac A and reopen the form. 创建 saves the profile and opens its conversation without sending.
3. Open 更多. Enable 模拟回执丢失 and 模拟请求授权. Open javis under Bots and send once. Use 查询回执 or background the app and return. The same message should have one decision in 活动. Switch workspaces and come back, then allow once or decline. Check that the Bot name stays visible and the tool event stays out of the transcript.
4. Repeat on each platform with the keyboard open, light and dark appearance, narrow and regular widths. Check touch targets, scrolling, focus, dismissal and Android Back. Record native device results separately from Web previews.

## Check

From this directory, run

```sh
npm run typecheck
npm test
node --test ../tests/client-policy.test.ts
```

The session uses the same connection lifecycle and receipt confirmation policy as Fleet Web. The offline tests cover target isolation, deferred model discovery, returning to the foreground, lost responses, duplicate sends and Bot drafts. Native development builds and keyboard checks are still needed before M1.
