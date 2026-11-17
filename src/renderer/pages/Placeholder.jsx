import React from 'react'
import { EuiPageTemplate } from '@elastic/eui'

export default function Placeholder({ title }) {
  return (
    <>
      <EuiPageTemplate.Header pageTitle={title} />
      <EuiPageTemplate.EmptyPrompt
        iconType="beaker"
        title={<h2>{title} is not implemented yet</h2>}
        body={<p>This section is coming soon.</p>}
      />
    </>
  )
}
