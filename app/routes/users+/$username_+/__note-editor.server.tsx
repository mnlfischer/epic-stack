import { requireUserId } from '#app/utils/auth.server.ts'
import { prisma } from '#app/utils/db.server.ts'
import { uploadNoteImage } from '#app/utils/storage.server.ts'
import { parseSubmission, report } from '@conform-to/react/future'
import { formatResult } from '@conform-to/zod/v4/future'
import { createId as cuid } from '@paralleldrive/cuid2'
import { data, redirect, type ActionFunctionArgs } from 'react-router'
import { z } from 'zod'
import { NoteEditorSchema, type ImageFieldset } from './__note-editor'

function imageHasFile(
	image: ImageFieldset,
): image is ImageFieldset & { file: NonNullable<ImageFieldset['file']> } {
	return Boolean(image.file?.size && image.file?.size > 0)
}

function imageHasId(
	image: ImageFieldset,
): image is ImageFieldset & { id: string } {
	return Boolean(image.id)
}

export async function action({ request }: ActionFunctionArgs) {
	console.log('Note Editor Action Called')
	const userId = await requireUserId(request)
	const formData = await request.formData()
	const submission = parseSubmission(formData)
	const result = await z.safeParseAsync(NoteEditorSchema, submission.payload)

	if (!result.success) {
		return data(
			{
				result: report(submission, {
					error: formatResult(result),
				}),
			},
			{ status: 400 },
		)
	}

	const { id: noteId, title, content, images } = result.data

	const note = await prisma.note.findUnique({
		select: { id: true },
		where: { id: noteId, ownerId: userId },
	})

	if (!note) {
		return data(
			{
				result: report(submission, {
					error: {
						formErrors: ['Note not found.'],
					},
				}),
			},
			{ status: 404 },
		)
	}

	if (!noteId) {
		throw new Error('Note ID is required.')
	}

	const imageUpdates = await Promise.all(
		images.filter(imageHasId).map(async (i) => {
			if (imageHasFile(i)) {
				return {
					id: i.id,
					altText: i.altText,
					objectKey: await uploadNoteImage(userId, noteId, i.file),
				}
			} else {
				return {
					id: i.id,
					altText: i.altText,
				}
			}
		}),
	)

	const newImages = await Promise.all(
		images
			.filter(imageHasFile)
			.filter((i) => !i.id)
			.map(async (image) => {
				return {
					altText: image.altText,
					objectKey: await uploadNoteImage(userId, noteId, image.file),
				}
			}),
	)

	const updatedNote = await prisma.note.upsert({
		select: { id: true, owner: { select: { username: true } } },
		where: { id: noteId },
		create: {
			id: noteId,
			ownerId: userId,
			title,
			content,
			images: { create: newImages },
		},
		update: {
			title,
			content,
			images: {
				deleteMany: { id: { notIn: imageUpdates.map((i) => i.id) } },
				updateMany: imageUpdates.map((updates) => ({
					where: { id: updates.id },
					data: {
						...updates,
						// If the image is new, we need to generate a new ID to bust the cache.
						id: updates.objectKey ? cuid() : updates.id,
					},
				})),
				create: newImages,
			},
		},
	})

	return redirect(
		`/users/${updatedNote.owner.username}/notes/${updatedNote.id}`,
	)
}
