"""Offline parity checks using synthetic halfvec data, no server needed."""
import unittest
import numpy as np
from exact_facts import accumulate, nearest, normalize


class StableNeighbors(unittest.TestCase):
    def test_duplicate_chunks_and_distance_ties(self):
        rng=np.random.default_rng(411)
        # Half precision on both sides, with identical embeddings across
        # different facts and repeated chunks per fact.
        raw=rng.normal(size=(213,512))
        with self.assertRaises(ValueError):
            normalize(raw)
        source=(raw/np.linalg.norm(raw,axis=1,keepdims=True)).astype(np.float16)
        probe=normalize(source[:71].astype(np.float64))
        data=[(i+1,b"head"+source[i].astype(">f2").tobytes()) for i in range(len(source))]
        data.append((214,data[0][1]))
        data.insert(2,(2,data[1][1]))
        def compute(batches):
            top=[(np.empty(0,np.int32),np.empty(0,np.float64)) for _ in probe]
            n=sum(accumulate(probe,rows,top) for rows in batches)
            self.assertEqual(n,214)
            return top
        original=compute([data])
        varied=compute([data[121:],data[53:121],data[:53]])
        for (ids,x),(permuted,y) in zip(original,varied,strict=True):
            self.assertEqual(len(set(ids)),128)
            np.testing.assert_array_equal(ids,permuted)
            np.testing.assert_allclose(x,y,atol=1e-12,rtol=0)
        self.assertEqual(original[0][0][:2].tolist(),[214,1])
        self.assertAlmostEqual(original[0][1][0],1.0)

    def test_near_tie_at_recall_boundary(self):
        values=np.array([1-.01*i for i in range(9)]+[.76378000001,.76378000002]+[.1]*130)
        ids=np.arange(len(values),dtype=np.int32)
        self.assertEqual(nearest(values,ids)[9],10)
        self.assertEqual(nearest(np.ones(141),ids)[:3].tolist(),[140,139,138])


if __name__=="__main__":
    unittest.main()
