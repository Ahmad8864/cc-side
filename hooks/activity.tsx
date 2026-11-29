import type { ClientModule } from 'claude-code'
import type { Activity } from '../shared/protocol.ts'
import { activityFrame } from '../shared/activity.ts'

// The line above the composer while Claude works, animated on the drawing thread so the
// pane is not redrawn for every frame. It takes no keys.
const ActivityLine: ClientModule<Activity> = (activity, surface) => {
  const { Box, Text } = surface.elements
  if (!surface.state) {
    surface.setState(true)
    surface.every(120, () => surface.setState(true))
  }
  const frame = activityFrame(activity, Date.now())
  return (
    <Box height={1}>
      <Text color="claude">
        {frame.glyph} {frame.label}…
      </Text>
      <Text dimColor>{frame.seconds ? ` (${frame.seconds}s)` : ''}</Text>
    </Box>
  )
}
export default ActivityLine
