import unittest

from src.prompt_parser import PRUNED_PREFIX, parse_combinecopy_prompt, scan_file_blocks_for_text

SEP = '-' * 35


def file_block(path, body, newline='\n'):
    return newline.join([SEP, f'FILE: {path}', SEP, '```py', body, '```', '', ''])


class PromptParserTests(unittest.TestCase):
    def test_files_and_request(self):
        raw = '--- FILE CONTEXT ---\n' + file_block('a.py', 'x = 1') + file_block('b.py', 'y = 2') + '--- USER REQUEST ---\nFix it\n'
        parsed = parse_combinecopy_prompt(raw)
        self.assertTrue(parsed['isStructured'])
        self.assertEqual([f['path'] for f in parsed['files']], ['a.py', 'b.py'])
        self.assertEqual(parsed['files'][0]['content'], 'x = 1')
        self.assertEqual(parsed['files'][1]['content'], 'y = 2')
        self.assertEqual(parsed['userRequest'], 'Fix it')

    def test_crlf_blocks(self):
        raw = file_block('a.py', 'x = 1', '\r\n') + file_block('b.py', 'y = 2', '\r\n')
        files = scan_file_blocks_for_text(raw)
        self.assertEqual([f['path'] for f in files], ['a.py', 'b.py'])
        self.assertEqual(files[0]['content'], 'x = 1')

    def test_header_inside_a_file_body_is_not_a_boundary(self):
        body = 'intro\n--- USER REQUEST ---\nnot a request'
        raw = '--- FILE CONTEXT ---\n' + file_block('notes.md', body) + '--- USER REQUEST ---\nReal request\n'
        parsed = parse_combinecopy_prompt(raw)
        self.assertEqual(len(parsed['files']), 1)
        self.assertIn('not a request', parsed['files'][0]['content'])
        self.assertEqual(parsed['userRequest'], 'Real request')

    def test_unfenced_preamble_payload(self):
        raw = 'Please look\n' + SEP + '\nFILE: a.txt\n' + SEP + '\nplain body\n'
        parsed = parse_combinecopy_prompt(raw)
        self.assertEqual(parsed['files'][0]['content'], 'plain body')
        self.assertEqual(parsed['userRequest'], 'Please look')
        self.assertEqual(parsed['requestSpans'][0]['kind'], 'preamble')

    def test_pruned_block_is_detected(self):
        raw = file_block('a.py', PRUNED_PREFIX + ' old)')
        block = scan_file_blocks_for_text(raw)[0]
        self.assertTrue(block['isPruned'])
        self.assertEqual(block['prunedReason'], 'old')

    def test_plain_text_is_not_structured(self):
        self.assertFalse(parse_combinecopy_prompt('just a question')['isStructured'])

    def test_plain_repository_line_without_files_or_headers_is_not_structured(self):
        self.assertFalse(parse_combinecopy_prompt('REPOSITORY: CombineWebUI')['isStructured'])

    def test_single_and_multiple_repositories_are_grouped(self):
        raw = (
            '--- DIRECTORY AST MAP ---\nREPOSITORY: RepoA\n\n├── a.py\n'
            '--- FILE CONTEXT ---\nREPOSITORY: RepoA\n\n' + file_block('a.py', 'a = 1')
            + 'REPOSITORY: RepoB\n\n' + file_block('a.py', 'b = 2') + file_block('c.py', 'c = 3')
            + '--- USER REQUEST ---\nCompare both\n'
        )
        parsed = parse_combinecopy_prompt(raw)
        self.assertTrue(parsed['isStructured'])
        self.assertEqual([r['name'] for r in parsed['repositories']], ['RepoA', 'RepoB'])
        self.assertEqual(parsed['repositories'][0]['fileIndices'], [0])
        self.assertEqual(parsed['repositories'][1]['fileIndices'], [1, 2])
        self.assertEqual(parsed['looseFileIndices'], [])
        self.assertEqual([f['repository'] for f in parsed['files']], ['RepoA', 'RepoB', 'RepoB'])
        self.assertEqual(parsed['sections'][0]['repository'], 'RepoA')
        self.assertEqual(parsed['userRequest'], 'Compare both')

    def test_bare_repo_preamble_excludes_repository_line_from_user_request(self):
        raw = 'REPOSITORY: CombineWebUI\n\n' + file_block('main.py', 'print(1)')
        parsed = parse_combinecopy_prompt(raw)
        self.assertTrue(parsed['isStructured'])
        self.assertIsNone(parsed['userRequest'])
        self.assertEqual(parsed['files'][0]['repository'], 'CombineWebUI')
        self.assertEqual(parsed['repositories'][0]['name'], 'CombineWebUI')

    def test_repository_line_inside_file_body_does_not_split_block(self):
        raw = ('REPOSITORY: RepoA\n\n' + file_block('doc.md', '```\nREPOSITORY: FakeRepo\n```')
               + 'REPOSITORY: RepoB\n\n' + file_block('b.py', 'y = 2'))
        parsed = parse_combinecopy_prompt(raw)
        self.assertEqual(len(parsed['files']), 2)
        self.assertIn('REPOSITORY: FakeRepo', parsed['files'][0]['content'])
        self.assertEqual([f['repository'] for f in parsed['files']], ['RepoA', 'RepoB'])


if __name__ == '__main__':
    unittest.main()
