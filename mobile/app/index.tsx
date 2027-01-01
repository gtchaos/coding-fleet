import { Text, View } from 'react-native'

export default function Index() {
  if (__DEV__) {
    const { Preview } = require('../src/Preview')
    return <Preview />
  }
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
      <Text>Fleet Mobile · Development build required</Text>
    </View>
  )
}
