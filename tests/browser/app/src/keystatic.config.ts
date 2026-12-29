import { collection, config, fields, singleton } from '@keystatic/core';

export const keystaticConfig = config({
  storage: {
    kind: 'local',
  },
  collections: {
    posts: collection({
      label: 'Posts',
      slugField: 'title',
      path: 'content/posts/*',
      format: { data: 'json' },
      schema: {
        title: fields.slug({ name: { label: 'Title' } }),
        summary: fields.text({ label: 'Summary', multiline: true }),
        cover: fields.image({
          label: 'Cover image',
          directory: 'public/images/posts',
          publicPath: '/images/posts/',
        }),
      },
    }),
  },
  singletons: {
    settings: singleton({
      label: 'Settings',
      path: 'content/settings',
      format: { data: 'json' },
      schema: {
        siteTitle: fields.text({ label: 'Site title' }),
        tagline: fields.text({ label: 'Tagline' }),
      },
    }),
  },
});
