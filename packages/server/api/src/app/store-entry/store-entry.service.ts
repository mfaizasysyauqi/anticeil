import { apId, ProjectId, sanitizeObjectForPostgresql } from '@activepieces/core-utils'
import { PutStoreEntryRequest, StoreEntry } from '@activepieces/shared'
import { repoFactory } from '../core/db/repo-factory'
import { StoreEntryEntity } from './store-entry-entity'

const storeEntryRepo = repoFactory<StoreEntry>(StoreEntryEntity)

export const storeEntryService = {
    async upsert({ projectId, request }: { projectId: ProjectId, request: PutStoreEntryRequest }): Promise<StoreEntry | null> {
        const value = sanitizeObjectForPostgresql(request.value)
        const insertResult = await storeEntryRepo().upsert({
            id: apId(),
            key: request.key,
            value,
            projectId,
        }, ['projectId', 'key'])

        return {
            projectId,
            key: request.key,
            value,
            id: insertResult.identifiers[0].id,
            created: insertResult.generatedMaps[0].created,
            updated: insertResult.generatedMaps[0].updated,
        }
    },
    async getOne({
        projectId,
        key,
    }: {
        projectId: ProjectId
        key: string
    }): Promise<StoreEntry | null> {
        return storeEntryRepo().findOneBy({
            projectId,
            key,
        })
    },
    async delete({
        projectId,
        key,
    }: {
        projectId: ProjectId
        key: string
    }): Promise<void> {
        await storeEntryRepo().delete({
            projectId,
            key,
        })
    },
    async deleteByPrefixes({
        projectId,
        prefixes,
    }: {
        projectId: ProjectId
        prefixes: string[]
    }): Promise<number> {
        const entries = await storeEntryRepo().findBy({ projectId })
        const toDelete = entries
            .filter((e) => prefixes.some((p) => e.key.startsWith(p)))
            .map((e) => e.id)
        if (toDelete.length > 0) {
            await storeEntryRepo().delete(toDelete)
        }
        return toDelete.length
    },
    async listKeysByPrefix({
        projectId,
        prefix,
    }: {
        projectId: ProjectId
        prefix: string
    }): Promise<string[]> {
        const entries = await storeEntryRepo().find({
            select: ['key'],
            where: { projectId },
        })
        return entries
            .map((e) => e.key)
            .filter((k) => k.startsWith(prefix))
    },
}