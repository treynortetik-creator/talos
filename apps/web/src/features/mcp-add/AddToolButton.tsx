// The "Add a tool" button of the session panel's Tools tab: one line in that tab, everything else is here.
import { Button } from '../../ui/index.ts'
import { AddToolSheet } from './AddToolSheet.tsx'

export function AddToolButton() {
  return (
    <AddToolSheet
      trigger={
        <Button variant="outline" className="mt-2" data-testid="add-tool-button">
          Add a tool
        </Button>
      }
    />
  )
}
