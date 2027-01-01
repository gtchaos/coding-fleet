import { useEffect, useReducer, useState, useRef } from 'react'
import {
  AppState,
  BackHandler,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useColorScheme,
} from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  ArrowUp,
  Bell,
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  Folder,
  ImagePlus,
  MessageCircle,
  Monitor,
  Plus,
  Radio,
  Search,
  Settings2,
  X,
  type LucideIcon,
} from 'lucide-react-native'
import { Fixture, targets } from './fixture.ts'
import { Session, scope } from './session.ts'

const tabs = [
  ['动态', Radio],
  ['Bots', Bot],
  ['对话', MessageCircle],
  ['活动', Bell],
  ['更多', Ellipsis],
] as const
type Sheet = '切换工作区' | '选择模型' | '新建 Bot' | '添加图片' | '演示设置' | '对话详情'
const purple = '#6254ce'
const light = {
  bg: '#f9f8f7',
  surface: '#ffffff',
  ink: '#17181d',
  muted: '#626570',
  line: '#e3e2e7',
  soft: '#f2f1f4',
  tint: '#f0edff',
  accent: purple,
}
const dark = {
  bg: '#111317',
  surface: '#191b21',
  ink: '#f1f1f3',
  muted: '#a9abb4',
  line: '#2a2d36',
  soft: '#23262d',
  tint: '#2b2745',
  accent: '#ada6ff',
}
type Action = { label: string; icon: LucideIcon; press: () => void; solid?: boolean; disabled?: boolean }
function IconButton({ label, icon: Icon, press, solid, disabled }: Action) {
  const colors = useColorScheme() === 'dark' ? dark : light
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      disabled={disabled}
      onPress={press}
      style={({ pressed }) => [
        s.icon,
        { backgroundColor: solid ? purple : 'transparent', opacity: disabled ? 0.4 : pressed ? 0.65 : 1 },
      ]}
    >
      <Icon size={22} color={solid ? 'white' : colors.ink} />
    </Pressable>
  )
}
function Row({
  title,
  detail,
  icon: Icon,
  press,
  checked,
}: {
  title: string
  detail?: string
  icon: LucideIcon
  press: () => void
  checked?: boolean
}) {
  const c = useColorScheme() === 'dark' ? dark : light
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={detail}
      accessibilityState={{ checked }}
      onPress={press}
      style={({ pressed }) => [s.row, { opacity: pressed ? 0.6 : 1 }]}
    >
      <View style={[s.icon, { backgroundColor: c.tint }]}>
        <Icon color={c.accent} size={22} />
      </View>
      <View style={s.flex}>
        <Text numberOfLines={1} style={[s.bold, { color: c.ink }]}>
          {title}
        </Text>
        {detail && (
          <Text numberOfLines={1} style={{ color: c.muted, marginTop: 4 }}>
            {detail}
          </Text>
        )}
      </View>
      {checked ? <Check size={19} color={c.accent} /> : <ChevronRight size={17} color={c.muted} />}
    </Pressable>
  )
}

function demo(notify: () => void) {
  const transport = new Fixture()
  let counter = 0
  const session = new Session(transport, targets[0], () => String(++counter), notify)
  return { session, transport }
}

export function Preview() {
  const [, redraw] = useReducer((n) => n + 1, 0)
  const [{ session, transport }] = useState(() => demo(redraw))
  const [tab, setTab] = useState(2)
  const [sheet, setSheet] = useState<Sheet>()
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState(false)
  const scrolledAway = useRef<string | null>(null)
  const history = useRef<React.ComponentRef<typeof ScrollView>>(null)
  const insets = useSafeAreaInsets()
  const c = useColorScheme() === 'dark' ? dark : light
  const text = { color: c.ink }
  const muted = { color: c.muted }
  const field = { outlineWidth: 0, backgroundColor: c.soft, color: c.ink }
  const { target, view, draft } = session
  const simulation = transport.space(target)
  const { entries, turns } = view.snapshot
  const { thread, profile: form } = view
  const { duplicate } = form
  const entry = entries.find((row) => row.id === thread)
  const waiting = entries.filter((row) => turns[row.id]?.some((t) => t.approval))
  const botForm = editing && (sheet === '新建 Bot' || sheet === '选择模型')
  useEffect(() => {
    session.connect(session.target)
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'active') session.resume()
      else session.pause()
    })
    return () => {
      listener.remove()
      session.pause()
    }
  }, [session])

  const historyKey = JSON.stringify([scope(target), thread])
  function close() {
    if (sheet === '选择模型' && editing) return setSheet('新建 Bot')
    setEditing(false)
    setSheet(undefined)
  }
  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (sheet) close()
      else if (thread) session.open()
      else return false
      return true
    })
    return () => listener.remove()
  })
  const connection = session.connection
  useEffect(() => {
    if (sheet === '选择模型' && connection) void session.loadModels()
  }, [session, sheet, connection])
  function choose() {
    setSheet('选择模型')
  }
  function saveBot() {
    if (session.saveProfile()) close()
  }
  function settings() {
    return (
      <>
        <Row
          title="切换工作区"
          detail={`${target.host} · ${target.workspace}`}
          icon={Folder}
          press={() => setSheet('切换工作区')}
        />
        <Row
          title="模拟回执丢失"
          detail="下一次发送后，手动查询或切回前台恢复"
          icon={Radio}
          checked={simulation.dropNext}
          press={() => {
            simulation.dropNext = !simulation.dropNext
            redraw()
          }}
        />
        <Row
          title="模拟请求授权"
          detail="下一次发送时显示一次性审批"
          icon={Bell}
          checked={simulation.approvals}
          press={() => {
            simulation.approvals = !simulation.approvals
            redraw()
          }}
        />
        <Text style={[s.hint, muted]}>本地模拟，不连接电脑或调用模型。重新加载后演示数据清空。</Text>
      </>
    )
  }
  function panel() {
    switch (sheet) {
      case '切换工作区':
        return targets.map((t) => (
          <Row
            key={scope(t)}
            title={`${t.host} · ${t.workspace}`}
            detail={t.origin}
            icon={Monitor}
            checked={scope(target) === scope(t)}
            press={() => {
              if (scope(t) !== scope(target)) {
                setSearch('')
                session.connect(t)
                setTab(2)
              }
              close()
            }}
          />
        ))
      case '演示设置':
        return settings()
      case '选择模型':
        return (
          session.options?.map((model) => (
            <Row
              key={model.name}
              title={model.name}
              detail={[model.agent, model.mode, model.images ? '支持图片' : '仅文字'].join(' · ')}
              icon={Bot}
              checked={(botForm ? form.model : draft.model)?.name === model.name}
              press={() => {
                if (botForm) session.editProfile({ model })
                else session.update({ model })
                close()
              }}
            />
          )) ?? <Text style={[s.hint, muted]}>正在加载模型…</Text>
        )
      case '添加图片':
        return (
          <Row
            title="添加示例图片"
            detail="仅模拟选择，不访问相册"
            icon={ImagePlus}
            press={() => {
              session.update({ photo: true })
              close()
            }}
          />
        )
      case '对话详情':
        return (
          <View style={s.gap}>
            <Text style={[s.bold, text]}>{entry?.title}</Text>
            {entry?.role && <Text style={text}>{entry.role}</Text>}
            <Text style={muted}>
              {[target.host, target.workspace, entry?.model.name, entry?.model.mode].join(' · ')}
            </Text>
            <Row title="切换工作区" icon={Folder} press={() => setSheet('切换工作区')} />
            <Row title="演示设置" icon={Settings2} press={() => setSheet('演示设置')} />
          </View>
        )
      case '新建 Bot':
        return (
          <View style={s.gap}>
            <Text style={muted}>
              {target.host} · {target.workspace}
            </Text>
            <TextInput
              accessibilityLabel="名称"
              placeholder="为 Bot 命名"
              maxLength={40}
              value={form.name}
              placeholderTextColor={c.muted}
              style={[s.input, field]}
              onChangeText={(name) => {
                session.editProfile({ name, duplicate: false })
              }}
            />
            <TextInput
              accessibilityLabel="角色"
              placeholder="它是谁，负责做什么？"
              maxLength={800}
              multiline
              value={form.role}
              placeholderTextColor={c.muted}
              style={[s.input, field, { minHeight: 96, textAlignVertical: 'top' }]}
              onChangeText={(role) => session.editProfile({ role })}
            />
            <Row title={form.model?.name ?? '选择模型'} icon={Bot} press={choose} />
            <Text style={muted}>
              {duplicate ? '已有同名 Bot，请换个名称。' : '保存后可单独发送第一条消息。'}
            </Text>
          </View>
        )
    }
  }

  function list() {
    if (tab === 4) return settings()
    if (tab === 0) {
      const active = entries.filter((row) => turns[row.id]?.some((turn) => !turn.reply))
      return (
        <>
          <Row
            title={target.host}
            detail={target.workspace}
            icon={Monitor}
            press={() => setSheet('切换工作区')}
          />
          <Text style={[s.bold, text]}>进行中</Text>
          {active.map((row) => (
            <Row
              key={row.id}
              title={row.title}
              detail={waiting.includes(row) ? '等待确认' : '正在回复…'}
              icon={row.role ? Bot : MessageCircle}
              press={() => session.open(row.id)}
            />
          ))}
          {!active.length && <Text style={[s.hint, muted]}>当前工作区没有进行中的对话</Text>}
        </>
      )
    }
    const filtered = entries.filter((row) => {
      if (tab === 1 && !row.role) return false
      if (tab === 3) return waiting.includes(row)
      if (tab !== 1 && !turns[row.id]) return false
      return row.title.toLowerCase().includes(search.toLowerCase())
    })
    return (
      <>
        <Row
          title={`${target.host} · ${target.workspace}`}
          detail="切换工作区"
          icon={Monitor}
          press={() => setSheet('切换工作区')}
        />
        {filtered.map((row) => {
          const last = turns[row.id]?.at(-1)
          const detail = waiting.includes(row) ? '等待确认' : last ? (last.reply ?? '正在回复…') : row.role
          return (
            <Row
              key={row.id}
              title={row.title}
              detail={detail}
              icon={row.role ? Bot : MessageCircle}
              press={() => session.open(row.id)}
            />
          )
        })}
        {!filtered.length && (
          <Text style={[s.hint, muted]}>
            {tab === 3 ? '暂时没有待处理事项' : search ? '没有匹配结果' : '暂时没有对话'}
          </Text>
        )}
      </>
    )
  }
  const conflict = draft.photo && draft.model && !draft.model.images
  const locked = !!draft.pending
  const visibleInHistory = thread && turns[thread]?.some((turn) => turn.id === draft.pending?.id)
  return (
    <SafeAreaView style={[s.flex, { backgroundColor: c.bg }]}>
      <KeyboardAvoidingView style={s.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={[s.top, { borderBottomColor: c.line }]}>
          {thread && <IconButton label="返回" icon={ChevronLeft} press={() => session.open()} />}
          <View style={s.flex}>
            <Text style={[thread ? s.bold : s.title, text]} numberOfLines={1}>
              {thread ? (entry?.title ?? '新建对话') : tabs[tab][0]}
            </Text>
            <Text numberOfLines={1} style={[s.caption, muted]}>
              {target.host} · {target.workspace} · 离线演示
            </Text>
          </View>
          <IconButton
            label={entry ? '对话详情' : '演示设置'}
            icon={entry ? Ellipsis : Settings2}
            press={() => setSheet(entry ? '对话详情' : '演示设置')}
          />
        </View>
        {thread ? (
          <>
            <ScrollView
              ref={history}
              key={historyKey}
              contentContainerStyle={s.scroll}
              keyboardShouldPersistTaps="handled"
              onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
                scrolledAway.current =
                  contentSize.height - contentOffset.y - layoutMeasurement.height < 56 ? null : historyKey
              }}
              scrollEventThrottle={100}
              onContentSizeChange={() => {
                if (scrolledAway.current !== historyKey) history.current?.scrollToEnd({ animated: false })
              }}
            >
              {entry?.role && !turns[thread] && <Text style={[s.hint, muted]}>{entry.role}</Text>}
              {turns[thread]?.map((turn) => (
                <View key={turn.id} style={s.gap}>
                  <View style={[s.bubble, { backgroundColor: c.tint }]}>
                    <Text style={[s.message, text]}>
                      {turn.input.photo ? '▧  示例图片  ' : ''}
                      {turn.input.body}
                    </Text>
                  </View>
                  <Text style={[s.bold, text]}>{entry?.role ? entry.title : turn.input.model.agent}</Text>
                  {turn.approval ? (
                    <View style={[s.card, { backgroundColor: c.surface }]}>
                      <Text style={text}>允许查看提交记录？（模拟）</Text>
                      <View style={s.row}>
                        {[false, true].map((allow) => (
                          <Pressable
                            key={String(allow)}
                            accessibilityRole="button"
                            style={[s.pill, { backgroundColor: c.soft }]}
                            onPress={() => transport.answer(target, thread, turn.id, allow)}
                          >
                            <Text style={{ color: c.accent }}>{allow ? '允许一次' : '拒绝'}</Text>
                          </Pressable>
                        ))}
                      </View>
                    </View>
                  ) : (
                    <Text selectable style={[s.message, text]}>
                      {turn.reply ?? '正在回复…'}
                    </Text>
                  )}
                </View>
              ))}
            </ScrollView>
            <View style={[s.editor, { backgroundColor: c.surface, borderColor: c.line }]}>
              {!visibleInHistory && draft.photo && (
                <View style={s.row}>
                  <ImagePlus size={18} color={c.accent} />
                  <Text style={[s.flex, text]}>示例图片.png</Text>
                  <IconButton
                    label="移除图片"
                    icon={X}
                    disabled={locked}
                    press={() => session.update({ photo: false })}
                  />
                </View>
              )}
              {!visibleInHistory && (
                <TextInput
                  accessibilityLabel="消息"
                  maxLength={4000}
                  editable={!locked}
                  multiline
                  value={draft.body}
                  onChangeText={(body) => session.update({ body })}
                  placeholderTextColor={c.muted}
                  placeholder={entry?.role ? `发消息给 ${entry.title}` : '发消息'}
                  style={[s.editorField, text, { outlineWidth: 0 }]}
                />
              )}
              {conflict && <Text style={muted}>当前模型不支持图片，请换模型或移除图片。</Text>}
              {locked && (
                <Text style={muted}>
                  {draft.pending?.checking ? '正在确认…' : '回执未收到，点右下角查询。'}
                </Text>
              )}
              <View style={s.controls}>
                {draft.model?.images !== false && !draft.photo && (
                  <IconButton
                    label="添加图片"
                    icon={Plus}
                    disabled={locked}
                    press={() => setSheet('添加图片')}
                  />
                )}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={entry ? '查看模型' : '选择模型'}
                  disabled={locked}
                  onPress={entry ? () => setSheet('对话详情') : choose}
                  style={[s.pill, { backgroundColor: c.soft, flexShrink: 1 }]}
                >
                  <Text style={[text, { flexShrink: 1 }]} numberOfLines={1}>
                    {draft.model?.name ?? '选择模型'}
                  </Text>
                  {!entry && <ChevronDown size={14} color={c.muted} />}
                </Pressable>
                {draft.model && (
                  <Text numberOfLines={1} style={{ color: c.accent, fontSize: 13, flexShrink: 0 }}>
                    {draft.model.mode}
                  </Text>
                )}
                <View style={s.flex} />
                <IconButton
                  label={locked ? '查询回执' : '发送'}
                  solid
                  disabled={!session.canSend}
                  icon={locked ? Radio : ArrowUp}
                  press={() => void session.submit()}
                />
              </View>
            </View>
          </>
        ) : (
          <>
            <ScrollView
              key={String(tab)}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={s.scroll}
            >
              {list()}
            </ScrollView>
            {(tab === 1 || tab === 2) && (
              <View style={[s.row, { paddingHorizontal: 16 }]}>
                <View style={[s.search, { backgroundColor: c.soft }]}>
                  <View>
                    <Search color={c.muted} size={18} />
                  </View>
                  <TextInput
                    accessibilityLabel={tab === 1 ? '搜索 Bots' : '搜索对话'}
                    value={search}
                    onChangeText={setSearch}
                    placeholderTextColor={c.muted}
                    placeholder={tab === 1 ? '搜索 Bots' : '搜索对话'}
                    style={[s.flex, text, { minWidth: 0, minHeight: 44, fontSize: 16, outlineWidth: 0 }]}
                  />
                  {!!search && <IconButton label="清除" icon={X} press={() => setSearch('')} />}
                </View>
                <IconButton
                  solid
                  label={tab === 1 ? '新建 Bot' : '新建对话'}
                  icon={Plus}
                  press={() => {
                    if (tab === 1) {
                      setEditing(true)
                      setSheet('新建 Bot')
                    } else session.open('new')
                  }}
                />
              </View>
            )}
            <View style={s.tabs}>
              {tabs.map(([label, Icon], i) => (
                <Pressable
                  key={label}
                  accessibilityRole="tab"
                  accessibilityLabel={label}
                  accessibilityState={{ selected: tab === i }}
                  style={s.tab}
                  onPress={() => {
                    setTab(i)
                    setSearch('')
                  }}
                >
                  <Icon color={tab === i ? c.accent : c.muted} size={22} />
                  <Text style={[s.caption, { color: tab === i ? c.accent : c.muted }]}>
                    {label}
                    {i === 3 && waiting.length ? ` · ${waiting.length}` : ''}
                  </Text>
                </Pressable>
              ))}
            </View>
          </>
        )}
      </KeyboardAvoidingView>
      <Modal
        visible={!!sheet}
        transparent
        animationType={Platform.OS === 'web' ? 'none' : 'fade'}
        onRequestClose={close}
      >
        <KeyboardAvoidingView style={s.scrim} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Pressable style={s.flex} accessibilityLabel="关闭" onPress={close} />
          <View style={[s.sheet, { backgroundColor: c.surface, paddingBottom: insets.bottom + 16 }]}>
            <View style={s.row}>
              <IconButton label="关闭面板" icon={X} press={close} />
              <Text style={[s.bold, text, s.flex, { textAlign: 'center' }]}>{sheet}</Text>
              {sheet === '新建 Bot' ? (
                <Pressable
                  accessibilityLabel="创建"
                  disabled={!form.name.trim() || !form.role.trim() || !form.model || duplicate}
                  accessibilityRole="button"
                  style={s.icon}
                  onPress={saveBot}
                >
                  <Text
                    style={{
                      color:
                        form.name.trim() && form.role.trim() && form.model && !duplicate ? c.accent : c.muted,
                    }}
                  >
                    创建
                  </Text>
                </Pressable>
              ) : (
                <View style={s.icon} />
              )}
            </View>
            <ScrollView keyboardShouldPersistTaps="handled">{panel()}</ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </SafeAreaView>
  )
}

const s = StyleSheet.create({
  flex: { flex: 1 },
  gap: { gap: 12 },
  title: { fontWeight: '700', fontSize: 26 },
  bold: { fontWeight: '600', fontSize: 16 },
  top: {
    minHeight: 70,
    paddingHorizontal: 15,
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  caption: { fontSize: 12, marginTop: 3 },
  message: { fontSize: 16, lineHeight: 24 },
  row: { minHeight: 54, paddingVertical: 6, flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 44, height: 44, borderRadius: 22, justifyContent: 'center', alignItems: 'center' },
  hint: { paddingVertical: 24, lineHeight: 22, textAlign: 'center' },
  tabs: { flexDirection: 'row', paddingVertical: 8 },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 48 },
  scroll: { paddingHorizontal: 18, paddingVertical: 14, gap: 14 },
  card: { padding: 14, borderRadius: 16 },
  bubble: {
    alignSelf: 'flex-end',
    maxWidth: '90%',
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 17,
  },
  pill: {
    minHeight: 44,
    borderRadius: 24,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 4,
  },
  scrim: { flex: 1, backgroundColor: '#0007', justifyContent: 'flex-end' },
  sheet: {
    maxHeight: '86%',
    paddingHorizontal: 18,
    paddingTop: 6,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
  },
  editor: { margin: 10, borderRadius: 24, borderWidth: 1, padding: 9, gap: 6 },
  controls: { flexDirection: 'row', gap: 5, alignItems: 'center' },
  editorField: { paddingHorizontal: 10, paddingVertical: 10, fontSize: 16, minHeight: 54, maxHeight: 160 },
  input: { fontSize: 16, padding: 14, minHeight: 48, borderRadius: 14 },
  search: {
    flex: 1,
    borderRadius: 22,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
})
